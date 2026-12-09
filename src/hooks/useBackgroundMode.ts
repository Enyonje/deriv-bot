"use client";

import { useEffect, useState } from "react";

type WakeLockSentinelLike = { release: () => Promise<void> };

/**
 * Keeps a running bot alive as far as a browser allows: holds a screen wake-lock, asks the browser not to
 * throttle the tab, warns before the tab is closed, and mirrors the bot status in the tab title.
 * A browser cannot run code once the tab is closed or the device sleeps.
 */
export function useBackgroundMode(running: boolean, statusText: string) {
    const [wakeLock, setWakeLock] = useState(false);
    const [alerts, setAlerts] = useState<NotificationPermission | "unsupported">(
        typeof Notification === "undefined" ? "unsupported" : Notification.permission,
    );

    useEffect(() => {
        if (!running) return;
        let lock: WakeLockSentinelLike | null = null;
        let released = false;
        let releaseWebLock: (() => void) | null = null;

        const acquire = async () => {
            try {
                const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<WakeLockSentinelLike> } };
                if (!nav.wakeLock || document.visibilityState !== "visible") return;
                lock = await nav.wakeLock.request("screen");
                if (released) await lock.release();
                else setWakeLock(true);
            } catch {
                setWakeLock(false);
            }
        };
        void acquire();
        const onVisible = () => document.visibilityState === "visible" && void acquire();
        document.addEventListener("visibilitychange", onVisible);

        // Best effort: a held Web Lock marks the tab as doing important work.
        try {
            if (navigator.locks) {
                void navigator.locks.request("deriv-bot-running", () => new Promise<void>((resolve) => { releaseWebLock = resolve; }));
            }
        } catch {
            /* unsupported */
        }

        const warn = (e: BeforeUnloadEvent) => {
            e.preventDefault();
            e.returnValue = "";
        };
        window.addEventListener("beforeunload", warn);

        return () => {
            released = true;
            document.removeEventListener("visibilitychange", onVisible);
            window.removeEventListener("beforeunload", warn);
            releaseWebLock?.();
            void lock?.release().catch(() => undefined);
            setWakeLock(false);
        };
    }, [running]);

    useEffect(() => {
        const original = document.title;
        document.title = running ? `● ${statusText} · Deriv Bot` : original;
        return () => {
            document.title = original;
        };
    }, [running, statusText]);

    async function enableAlerts() {
        if (typeof Notification === "undefined") return;
        setAlerts(await Notification.requestPermission());
    }

    function notify(title: string, body: string) {
        try {
            if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.visibilityState === "hidden") {
                new Notification(title, { body });
            }
        } catch {
            /* ignore */
        }
    }

    return { wakeLock, alerts, enableAlerts, notify };
}
