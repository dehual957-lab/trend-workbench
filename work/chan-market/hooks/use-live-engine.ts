"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  controlIdempotencyKey,
  createLiveEngineClient,
  LiveEngineError,
  type LiveEngineClient,
} from '@/lib/live-engine-client';
import type {
  ControlAuditView,
  EngineSnapshot,
  LiveConnectionState,
} from '@/lib/live-engine-types';

const POLL_MS = 2_500;
const CONTROL_POLL_MS = 1_000;
const CONTROL_POLL_LIMIT = 20;

export interface LiveEngineState {
  snapshot: EngineSnapshot | null;
  status: LiveConnectionState;
  error: string | null;
  lastFetchOkAt: number | null;
  control: ControlAuditView | null;
  loading: boolean;
  client: LiveEngineClient;
  refresh: () => Promise<void>;
  sendControl: (
    action: 'pause' | 'reconcile' | 'kill' | 'strategies',
    payload?: Record<string, unknown>,
  ) => Promise<ControlAuditView | null>;
}

function errorText(error: unknown): string {
  if (error instanceof LiveEngineError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export function useLiveEngine(): LiveEngineState {
  const client = useMemo(() => createLiveEngineClient(), []);
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [status, setStatus] = useState<LiveConnectionState>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [lastFetchOkAt, setLastFetchOkAt] = useState<number | null>(null);
  const [control, setControl] = useState<ControlAuditView | null>(null);
  const [loading, setLoading] = useState(true);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const next = await client.fetchSnapshot();
      if (!mounted.current) return;
      setSnapshot(next);
      setLastFetchOkAt(Date.now());
      setError(null);
      setStatus(next.stale || next.staleReason !== null ? 'stale' : 'online');
    } catch (caught) {
      if (!mounted.current) return;
      setError(errorText(caught));
      setStatus('offline');
    } finally {
      inFlight.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  const pollControl = useCallback(
    async (id: number) => {
      for (let attempt = 0; attempt < CONTROL_POLL_LIMIT; attempt += 1) {
        try {
          const next = await client.fetchControl(id);
          if (!mounted.current) return next;
          setControl(next);
          if (next.status !== 'IN_PROGRESS') return next;
        } catch (caught) {
          if (!mounted.current) return null;
          setError(errorText(caught));
          return null;
        }
        await new Promise((resolve) => window.setTimeout(resolve, CONTROL_POLL_MS));
      }
      return null;
    },
    [client],
  );

  const sendControl = useCallback(
    async (action: 'pause' | 'reconcile' | 'kill' | 'strategies', payload: Record<string, unknown> = {}) => {
      try {
        const accepted = await client.control(action, payload, controlIdempotencyKey());
        const result = await pollControl(accepted.controlAuditId);
        void refresh();
        return result;
      } catch (caught) {
        setError(errorText(caught));
        return null;
      }
    },
    [client, pollControl, refresh],
  );

  return {
    snapshot,
    status,
    error,
    lastFetchOkAt,
    control,
    loading,
    client,
    refresh,
    sendControl,
  };
}