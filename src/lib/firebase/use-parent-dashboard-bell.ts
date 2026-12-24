"use client";

import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  Timestamp,
  writeBatch,
} from "firebase/firestore";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DashboardNotificationRow } from "@/components/dashboard/dashboard-notifications-modal";
import { getFirebaseDb } from "@/lib/firebase/client-app";
import { setAppIconBadgeCount } from "@/lib/ios/app-badge";

/** Cloud Functions(등원·반 출결·기간 결석 알림, `attendance-send-core.ts`)가 기록 — 클라이언트는 읽기만 */
export const PARENT_USER_DASHBOARD_BELL_COLLECTION = "dashboardBellItems";

function formatWhen(ts: Timestamp | undefined): string | undefined {
  if (!ts) return undefined;
  try {
    return ts.toDate().toLocaleString("ko-KR", {
      dateStyle: "short",
      timeStyle: "short",
    });
  } catch {
    return undefined;
  }
}

/**
 * 학부모 대시보드 알림벨 — 자녀 출석/결석 알림과 공지(인앱 목록). 공지 줄은 그 공지로 가는 버튼이 붙는다.
 */
export function useParentDashboardBell(parentUid: string | null) {
  const [rows, setRows] = useState<
    { id: string; body: string; createdAt?: Timestamp; noticeHref?: string }[]
  >([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!parentUid) {
      setRows([]);
      setError(null);
      return;
    }
    const db = getFirebaseDb();
    const qy = query(
      collection(db, "users", parentUid, PARENT_USER_DASHBOARD_BELL_COLLECTION),
      orderBy("createdAt", "desc"),
      limit(50),
    );
    const unsub = onSnapshot(
      qy,
      (snap) => {
        setError(null);
        setRows(
          snap.docs.map((d) => {
            const data = d.data() as Record<string, unknown>;
            const body = typeof data.body === "string" ? data.body : "알림";
            const createdAt = data.createdAt instanceof Timestamp ? data.createdAt : undefined;
            // 앱 안 학부모 주소만(서버가 만드는 값)
            // `at`은 알림마다 달라 같은 공지를 보고 있어도 새로 열린다
            const noticeHref =
              data.kind === "notice" && typeof data.href === "string" && data.href.startsWith("/parent/notices?")
                ? `${data.href}&at=${createdAt?.toMillis() ?? 0}`
                : undefined;
            return { id: d.id, body, createdAt, noticeHref };
          }),
        );
      },
      (err) => {
        setError(err.message || "알림을 불러오지 못했습니다.");
        setRows([]);
      },
    );
    return () => unsub();
  }, [parentUid]);

  const items = useMemo((): DashboardNotificationRow[] => {
    return rows.map((r) => ({
      id: r.id,
      title: r.body,
      detail: formatWhen(r.createdAt),
      ...(r.noticeHref ? { href: r.noticeHref, hrefLabel: "공지 보기" } : {}),
    }));
  }, [rows]);

  useEffect(() => {
    setAppIconBadgeCount(items.length, { badgeUserId: parentUid ?? undefined });
  }, [items.length, parentUid]);

  const deleteItem = useCallback(
    async (id: string) => {
      if (!parentUid) return;
      const db = getFirebaseDb();
      await deleteDoc(
        doc(db, "users", parentUid, PARENT_USER_DASHBOARD_BELL_COLLECTION, id),
      );
    },
    [parentUid],
  );

  const deleteAllItems = useCallback(async () => {
    if (!parentUid) return;
    const db = getFirebaseDb();
    const qy = query(
      collection(db, "users", parentUid, PARENT_USER_DASHBOARD_BELL_COLLECTION),
      orderBy("createdAt", "desc"),
      limit(50),
    );
    const snap = await getDocs(qy);
    if (snap.empty) return;
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }, [parentUid]);

  return { items, error, count: items.length, deleteItem, deleteAllItems };
}
