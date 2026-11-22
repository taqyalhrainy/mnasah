import { useEffect, useRef } from 'react';

// An original two-note pulse. Its gain envelope stays on the audio clock even
// when the tab's timers are throttled.
export function useLessonRingtone(activeUntil?: number) {
  const audioRef = useRef<AudioContext | null>(null);
  const playRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const unlock = () => {
      if (typeof AudioContext === 'undefined') return;
      try {
        const audio = audioRef.current ??= new AudioContext();
        if (audio.state === 'running') return;
        void audio.resume().then(() => playRef.current()).catch(() => undefined);
      } catch { /* Browser sound permission is independent of the alert. */ }
    };
    document.addEventListener('click', unlock, { passive: true });
    document.addEventListener('keydown', unlock, { passive: true });
    if (navigator.userActivation?.hasBeenActive) unlock();
    return () => {
      document.removeEventListener('click', unlock);
      document.removeEventListener('keydown', unlock);
      void audioRef.current?.close().catch(() => undefined);
      audioRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!activeUntil) return;
    let output: GainNode | undefined;
    const stop = () => { output?.disconnect(); output = undefined; };
    const play = () => {
      const audio = audioRef.current;
      const remaining = Math.min(15, (activeUntil - Date.now()) / 1000);
      if (output || audio?.state !== 'running' || remaining <= 0) return;
      output = audio.createGain();
      output.gain.value = .24;
      output.connect(audio.destination);
      const start = audio.currentTime + .02;
      for (let cycle = 0; cycle < remaining; cycle += 2.4) {
        for (const [offset, frequency] of [[0, 415], [.28, 554], [.55, 494]]) {
          const delay = cycle + offset;
          if (delay + .08 >= remaining) continue;
          const from = start + delay;
          const end = start + Math.min(delay + .22, remaining);
          const tone = audio.createOscillator();
          const envelope = audio.createGain();
          tone.type = 'sine';
          tone.frequency.value = frequency;
          envelope.gain.setValueAtTime(0, from);
          envelope.gain.linearRampToValueAtTime(.8, from + .025);
          envelope.gain.exponentialRampToValueAtTime(.001, end);
          tone.connect(envelope).connect(output);
          tone.onended = () => { tone.disconnect(); envelope.disconnect(); };
          tone.start(from); tone.stop(end);
        }
      }
    };
    const visibilityChanged = () => {
      if (activeUntil <= Date.now()) stop();
      else if (document.visibilityState === 'visible') play();
    };
    playRef.current = play;
    play();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      stop();
      playRef.current = () => undefined;
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [activeUntil]);
}
