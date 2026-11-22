import { useEffect, useState } from 'react';
import { request, type Portal } from './platformApi';

type CallToken = { platform: 'android' | 'ios'; token: string; environment: string };

export function useNativeLessonCalls(portal: Portal, userId?: string) {
  const [enabledFor, setEnabledFor] = useState('');
  const account = userId && portal !== 'admin' ? `${portal}:${userId}` : '';
  useEffect(() => {
    const bridge = (window as Window & { ImtidadNativeCalls?: { postMessage: (message: string) => void } }).ImtidadNativeCalls;
    setEnabledFor('');
    if (!account || !bridge || location.origin !== 'https://emtidad-alelm.onrender.com') return;
    let currentRequest: AbortController | undefined;
    let registeredToken = '';
    let pendingToken = '';
    const register = (event: Event) => {
      const device = (event as CustomEvent<CallToken>).detail;
      if (!device?.token) {
        currentRequest?.abort();
        registeredToken = '';
        pendingToken = '';
        setEnabledFor('');
        return;
      }
      if (device.token === registeredToken || device.token === pendingToken) return;
      currentRequest?.abort();
      const controller = new AbortController();
      currentRequest = controller;
      pendingToken = device.token;
      void request<{ enabled: boolean }>(`${portal}/native-calls/register`, device, controller.signal).then(({ enabled }) => {
        if (controller.signal.aborted) return;
        registeredToken = enabled ? device.token : '';
        setEnabledFor(enabled ? account : '');
      }).catch(() => undefined).finally(() => {
        if (currentRequest === controller) pendingToken = '';
      });
    };
    const check = () => { if (document.visibilityState === 'visible') bridge.postMessage('token'); };
    window.addEventListener('imtidad-native-call-token', register);
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    check();
    return () => {
      currentRequest?.abort();
      window.removeEventListener('imtidad-native-call-token', register);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [account, portal]);
  return Boolean(account && enabledFor === account);
}
