import { useEffect, useRef, useState } from 'react'

// Keep the final seek inside the timeline the decoder can actually render:
// seeking to exactly `duration` can show nothing at all.
const END_EPSILON = 0.05

// Sub-frame differences are not worth a seek. At 24fps one frame is ~0.042s.
const MIN_TIME_DELTA = 1 / 60

// If the film never produces valid metadata we stop waiting and degrade to the
// still image instead of leaving a spinner on screen.
const READY_TIMEOUT_MS = 10000

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)

/**
 * Scroll-scrubbed video.
 *
 * The film never plays: `currentTime` is derived purely from the reader's
 * position inside the scroll track, so the timeline advances with downward
 * scrolling, reverses with upward scrolling, and holds still when they stop.
 *
 * Performance shape:
 *   scroll event -> mark work pending -> requestAnimationFrame -> seek
 * The scroll listener does no measuring and touches no React state, so a
 * scrub costs no re-renders. Progress is written straight onto the node by the
 * caller's `onProgress` callback.
 *
 * Returns `{ status }`: 'loading' | 'ready' | 'error'.
 */
export default function useScrollScrubVideo({ trackRef, videoRef, enabled, onProgress }) {
  const [status, setStatus] = useState('loading')
  // Lets the readiness effect ask the scrub loop for one update as soon as the
  // film becomes seekable (honours scrolling done while it was loading).
  const tickRef = useRef(null)
  const progressRef = useRef(onProgress)
  progressRef.current = onProgress

  // ---- readiness ----------------------------------------------------------
  useEffect(() => {
    if (!enabled) return
    const video = videoRef.current
    if (!video) {
      setStatus('error')
      return
    }

    let settled = false
    let timer = 0

    const usableDuration = () => Number.isFinite(video.duration) && video.duration > 0

    const settle = (next) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      setStatus(next)
      if (next === 'ready') tickRef.current?.()
    }

    // Only a film that is still without frames after the grace period is
    // abandoned (stalled network / autoplay blocked). Background tabs never
    // load media, so they are not counted.
    const armTimeout = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (settled) return
        if (document.hidden) {
          armTimeout()
          return
        }
        settled = true
        setStatus('error')
      }, READY_TIMEOUT_MS)
    }

    // iOS Safari ignores preload="auto" until playback starts. A muted inline
    // play()/pause() unlocks buffering without ever showing motion: the film
    // is hidden until ready, and seekTo() pauses before every seek.
    // Everywhere else preload="auto" already loads the film, and starting
    // playback there can leave the paused video painting black frames after
    // a seek — so only iOS is kicked.
    const isIOS =
      /iP(hone|ad|od)/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    const kick = () => {
      if (!isIOS || video.readyState >= 2) return
      try {
        const p = video.play()
        if (p && typeof p.catch === 'function') p.catch(() => {})
      } catch {
        /* ignore */
      }
    }

    // "Ready" means frames are decodable (readyState >= 2), not merely that
    // metadata arrived — otherwise a slow connection reveals an empty frame.
    const onReady = () => {
      if (usableDuration() && video.readyState >= 2) {
        if (!video.paused) video.pause()
        settle('ready')
      }
    }
    const onError = () => settle('error')
    const onPlaying = () => video.pause()
    const onVisible = () => {
      if (!document.hidden && !settled) kick()
    }

    video.addEventListener('loadeddata', onReady)
    video.addEventListener('canplay', onReady)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('error', onError)
    document.addEventListener('visibilitychange', onVisible)

    // Already buffered (warm cache / fast local file).
    if (usableDuration() && video.readyState >= 2) {
      settle('ready')
    } else {
      armTimeout()
      kick()
    }

    return () => {
      clearTimeout(timer)
      video.removeEventListener('loadeddata', onReady)
      video.removeEventListener('canplay', onReady)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('error', onError)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [enabled, videoRef])

  // ---- scrub loop ---------------------------------------------------------
  useEffect(() => {
    if (!enabled) return
    const track = trackRef.current
    const video = videoRef.current
    if (!track || !video) return

    let rafId = 0
    let trackTop = 0
    let scrubDistance = 1
    let desiredTime = -1 // newest target the scroll position asks for
    let soughtTime = -1 // target of the seek we last handed to the decoder
    let reported = -1

    // Measured only on mount/resize — never inside a scroll handler.
    const measure = () => {
      const rect = track.getBoundingClientRect()
      trackTop = rect.top + window.scrollY
      // Only the distance the sticky viewport is actually pinned for counts:
      // total track height minus the viewport it holds.
      scrubDistance = Math.max(rect.height - window.innerHeight, 1)
    }

    const readProgress = () => clamp01((window.scrollY - trackTop) / scrubDistance)

    const seekTo = (progress) => {
      const duration = video.duration
      if (!Number.isFinite(duration) || duration <= 0) return // metadata not in yet
      const time = Math.min(progress * duration, Math.max(duration - END_EPSILON, 0))
      desiredTime = time
      if (time === soughtTime) return
      if (Math.abs(time - video.currentTime) < MIN_TIME_DELTA) {
        soughtTime = time
        return
      }
      soughtTime = time
      try {
        // The film never plays: the scrub owns currentTime (also stops the
        // muted play() used to unlock buffering on iOS).
        if (!video.paused) video.pause()
        video.currentTime = time
      } catch {
        /* seeking unsupported — the still fallback stays visible */
      }
    }

    // Seeking is asynchronous, so the frame on screen can lag the latest scroll
    // position. Converge as soon as the seek lands rather than smoothing it out
    // (smoothing would visibly detach the film from the scroll wheel).
    const onSeeked = () => {
      if (desiredTime < 0 || desiredTime === soughtTime) return
      try {
        video.currentTime = desiredTime
        soughtTime = desiredTime
      } catch {
        /* ignore */
      }
    }

    const tick = () => {
      rafId = 0
      const progress = readProgress()
      if (progress !== reported) {
        reported = progress
        progressRef.current?.(progress)
      }
      seekTo(progress)
    }
    tickRef.current = tick

    // One frame of work per burst of scroll events.
    const requestTick = () => {
      if (!rafId) rafId = requestAnimationFrame(tick)
    }
    const onResize = () => {
      measure()
      requestTick()
    }

    measure()
    tick() // sets the entry frame, including a restored mid-hero scroll position

    window.addEventListener('scroll', requestTick, { passive: true })
    window.addEventListener('resize', onResize)
    video.addEventListener('seeked', onSeeked)

    let observer = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(onResize)
      observer.observe(track)
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = 0
      tickRef.current = null
      window.removeEventListener('scroll', requestTick)
      window.removeEventListener('resize', onResize)
      video.removeEventListener('seeked', onSeeked)
      observer?.disconnect()
    }
  }, [enabled, trackRef, videoRef])

  return { status, failed: status === 'error' }
}
