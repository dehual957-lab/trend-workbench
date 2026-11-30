"use client";

import { useEffect, useRef } from 'react';

import { pickNewExecutions } from '@/lib/desktop-notifications';
import type { EngineSnapshot } from '@/lib/live-engine-types';

/**
 * 轮询快照里的 recentExecutions，出现新的下单事件时弹系统通知。
 * 首次拿到快照只记录水位，不补弹历史；页面在后台时浏览器仍会展示通知。
 */
export function useExecutionNotifications(snapshot: EngineSnapshot | null, enabled: boolean): void {
  const lastSeen = useRef<number | null>(null);

  useEffect(() => {
    const events = snapshot?.recentExecutions ?? [];
    if (lastSeen.current === null) {
      lastSeen.current = events.reduce((max, event) => Math.max(max, event.id), 0);
      return;
    }
    const { notifications, maxId } = pickNewExecutions(events, lastSeen.current);
    lastSeen.current = Math.max(lastSeen.current, maxId);
    if (!enabled || notifications.length === 0) return;
    if (typeof window === 'undefined' || typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;
    for (const item of notifications) {
      try {
        new Notification(item.title, { body: item.body, tag: `tw-exec-${item.id}`, requireInteraction: item.critical });
      } catch {
        /* 通知失败不影响看板 */
      }
    }
  }, [snapshot, enabled]);
}