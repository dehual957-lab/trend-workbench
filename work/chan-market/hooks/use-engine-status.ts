"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import type { EngineStatusPayload } from '@/lib/engine-status';

/**
 * 轮询 /api/engine/status。只在浏览器里跑：页面隐藏时暂停，
 * 失败保留上一份数据并标记 stale，避免面板在抖动时闪烁。
 */
export function useEngineStatus(intervalMs = 5000) {
  const [status, setStatus] = useState<EngineStatusPayload | null>(null);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const tickRef = useRef<() => void>(() => {});

  const poll = useCallback(async () => {
    if (typeof document === 'undefined' || document.hidden) return;
    if (requestRef.current) return;
    const current = new AbortController();
    requestRef.current = current;
    try {
      const response = await fetch('/api/engine/status', {
        cache: 'no-store',
        signal: AbortSignal.any([current.signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid payload');
      setStatus(body as EngineStatusPayload);
      setError('');
      setStale(false);
    } catch (caught) {
      if (current.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : String(caught));
      setStale(true);
    } finally {
      if (requestRef.current === current) requestRef.current = null;
    }
  }, []);

  useEffect(() => {
    tickRef.current = () => void poll();
  }, [poll]);

  useEffect(() => {
    let timer: number | undefined;
    let alive = true;
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (!alive) return;
        void poll().finally(schedule);
      }, intervalMs);
    };
    void poll().finally(() => {
      if (alive) schedule();
    });
    const onVisible = () => {
      if (document.hidden) return;
      window.clearTimeout(timer);
      void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [poll, intervalMs]);

  return { status, error, stale, refresh: () => void poll() };
}