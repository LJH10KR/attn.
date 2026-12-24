"use client";

import { onAuthStateChanged } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBootOverlay } from "@/components/boot/boot-overlay";
import { DashboardBottomScrim } from "@/components/dashboard/dashboard-bottom-scrim";
import { DashboardNotificationsModal } from "@/components/dashboard/dashboard-notifications-modal";
import { DashboardRoleHeader } from "@/components/dashboard/dashboard-role-header";
import { NoticeBody } from "@/components/notice/notice-body";
import { useParentBottomTabs, useParentNoticeUnread } from "@/components/parent/parent-notice-unread";
import { useRoleLogout } from "@/lib/auth/use-role-logout";
import { getFirebaseAuth, getFirebaseDb } from "@/lib/firebase/client-app";
import { useAuthProfile } from "@/lib/firebase/use-auth-profile";
import { useParentDashboardBell } from "@/lib/firebase/use-parent-dashboard-bell";
import {
  getParentNotice,
  isPermissionDenied,
  listParentNotices,
  noticeErrorMessage,
  type NoticeCursor,
  type ParentNoticeDetail,
  type ParentNoticeItem,
  type ParentNoticeList,
} from "@/lib/notice/notice-api";
import { markOpenedSince, noticeDateTime, parentNoticeKey, renotifiedLabel } from "@/lib/notice/notice-format";
import { academyLabelForGreeting } from "@/lib/ui/dashboard-greetings";
import { buildDashboardHeaderProfile } from "@/lib/ui/dashboard-header-profile";

const glassCard = "glass-card";

/** 상단 표시용(학원 이름·내 이름) — 학부모 홈과 같은 문서 */
function useParentHeader(uid: string | null) {
  const [header, setHeader] = useState<{
    academyId: string;
    academyName: string | null;
    displayName: string | null;
    phone: string | null;
    googleLinked: boolean;
    googleEmail: string | null;
  } | null>(null);
  useEffect(() => {
    const user = getFirebaseAuth().currentUser;
    if (!uid || !user) return;
    let cancelled = false;
    void (async () => {
      try {
        const academyId = String((await user.getIdTokenResult()).claims.academyId ?? "");
        if (!academyId) return;
        const db = getFirebaseDb();
        const [academy, parent] = await Promise.all([
          getDoc(doc(db, "academies", academyId)),
          getDoc(doc(db, "academies", academyId, "parents", uid)),
        ]);
        if (cancelled) return;
        const p = parent.data();
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
        setHeader({
          academyId,
          academyName: str(academy.data()?.name),
          displayName: str(p?.displayName),
          phone: str(p?.phone),
          googleLinked: p?.googleLinked === true,
          googleEmail: str(p?.googleEmail),
        });
      } catch {
        /* 상단 이름만 비어 보임 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [uid]);
  return header;
}

function NoticeMeta({ notice }: { notice: ParentNoticeItem | ParentNoticeDetail }) {
  const renotified = renotifiedLabel(notice.publishedAtMs, notice.notifiedAtMs);
  return (
    <p className="mt-1 break-keep text-[11px] text-neutral-500">
      {[
        notice.academyName,
        notice.authorName === notice.academyName ? null : notice.authorName,
        noticeDateTime(notice.publishedAtMs),
        renotified,
        !renotified && notice.editedAtMs ? "수정됨" : null,
      ]
        .filter(Boolean)
        .join(" · ")}
    </p>
  );
}

function NoticeCard({ notice, onOpen }: { notice: ParentNoticeItem; onOpen: () => void }) {
  return (
    <li>
      <button type="button" onClick={onOpen} className={`block w-full p-4 text-left ${glassCard}`} data-notice-item={notice.id}>
        <span className="flex items-start gap-2">
          {notice.unread ? (
            <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-red-600" aria-label="안 읽음" role="img" />
          ) : null}
          <span className={`min-w-0 flex-1 break-words text-sm ${notice.unread ? "font-semibold" : "font-medium"} text-foreground`}>
            {notice.title}
          </span>
          {notice.pinned ? (
            <span className="shrink-0 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-900">고정</span>
          ) : null}
        </span>
        <span className="mt-1 line-clamp-2 break-words text-xs text-neutral-600 dark:text-neutral-400">{notice.preview}</span>
        <NoticeMeta notice={notice} />
        {notice.childNames.length > 0 ? (
          <span className="mt-1 block text-[11px] text-neutral-500">자녀 · {notice.childNames.join(", ")}</span>
        ) : null}
      </button>
    </li>
  );
}

type ListState = {
  data: ParentNoticeList | null;
  error: string | null;
  busy: boolean;
};

type DetailState =
  | { key: string; status: "loading" }
  | { key: string; status: "ok"; notice: ParentNoticeDetail }
  | { key: string; status: "error"; message: string };

export function ParentNoticesScreen() {
  const router = useRouter();
  const params = useSearchParams();
  const academyParam = params.get("academy");
  const noticeParam = params.get("notice");
  /** 벨·푸시로 온 열기마다 달라지는 값 — 같은 공지를 다시 알렸을 때도 새로 연다 */
  const alertParam = params.get("at");
  const detailKey = academyParam && noticeParam ? `${academyParam}/${noticeParam}` : null;

  const { hide: hideBootOverlay } = useBootOverlay();
  const { profile: authProfile } = useAuthProfile();
  const { setCount: setUnread, refresh: refreshUnread } = useParentNoticeUnread();
  const bottomTabs = useParentBottomTabs("notices");
  const { logout: onLogout, logoutBusy, logoutModal } = useRoleLogout({ redirectTo: "/login/parent", role: "parent" });

  const [uid, setUid] = useState<string | null>(null);
  const [list, setList] = useState<ListState>({ data: null, error: null, busy: true });
  const [moreBusy, setMoreBusy] = useState(false);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const header = useParentHeader(uid);
  const bell = useParentDashboardBell(uid);

  const listSeqRef = useRef(0);
  /**
   * 이 화면에서 연 공지 — 열기 전에 보낸 목록 응답이 늦게 와도 안 읽음으로 되돌리지 않는다.
   * `count`는 열기가 끝날 때마다(실패 포함), `keys`에는 성공한 것만 그때의 순번으로.
   */
  const openedRef = useRef<{ count: number; keys: Map<string, number> }>({ count: 0, keys: new Map() });
  const openedFromListRef = useRef(false);

  useEffect(() => hideBootOverlay(), [hideBootOverlay]);

  useEffect(
    () =>
      onAuthStateChanged(getFirebaseAuth(), (user) => {
        if (!user) {
          setUid(null);
          router.replace("/login/parent");
          return;
        }
        setUid(user.uid);
      }),
    [router],
  );

  const loadList = useCallback(async () => {
    const seq = ++listSeqRef.current;
    const openedBefore = openedRef.current.count;
    setList((s) => ({ ...s, busy: true, error: null }));
    try {
      const data = await listParentNotices();
      if (seq !== listSeqRef.current) return;
      if (openedRef.current.count === openedBefore) setUnread(data.unreadCount);
      else {
        data.pinned = markOpenedSince(data.pinned, openedRef.current.keys, openedBefore);
        data.items = markOpenedSince(data.items, openedRef.current.keys, openedBefore);
        void refreshUnread();
      }
      setList({ data, error: null, busy: false });
    } catch (e) {
      if (seq !== listSeqRef.current) return;
      // 학부모가 아니거나 비활성 — 학부모 첫 화면이 갈 곳을 정함
      if (isPermissionDenied(e)) {
        router.replace("/parent");
        return;
      }
      setList((s) => ({ ...s, busy: false, error: noticeErrorMessage(e, "공지를 불러오지 못했어요.") }));
    }
  }, [router, setUnread, refreshUnread]);

  useEffect(() => {
    if (uid) void loadList();
  }, [uid, loadList]);

  useEffect(() => {
    if (!uid) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadList();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [uid, loadList]);

  // 여는 순간 읽음이 되므로 주소에 공지가 있을 때만 부른다(미리 불러오지 않음)
  useEffect(() => {
    if (!uid || !academyParam || !noticeParam) {
      setDetail(null);
      return;
    }
    const key = parentNoticeKey({ academyId: academyParam, id: noticeParam });
    let cancelled = false;
    setDetail({ key, status: "loading" });
    window.scrollTo(0, 0);
    const afterOpen = (opened: boolean) => {
      openedRef.current.count += 1;
      if (opened) openedRef.current.keys.set(key, openedRef.current.count);
      void refreshUnread();
      // 벨·푸시로 왔으면 목록에 없는 새 글일 수 있다
      if (alertParam) void loadList();
    };
    void getParentNotice(academyParam, noticeParam).then(
      ({ notice }) => {
        afterOpen(true);
        setList((s) => {
          if (!s.data) return s;
          const read = (n: ParentNoticeItem) => (parentNoticeKey(n) === key ? { ...n, unread: false } : n);
          return { ...s, data: { ...s.data, pinned: s.data.pinned.map(read), items: s.data.items.map(read) } };
        });
        if (!cancelled) setDetail({ key, status: "ok", notice });
      },
      (e) => {
        afterOpen(false);
        if (!cancelled) {
          setDetail({ key, status: "error", message: noticeErrorMessage(e, "공지를 불러오지 못했어요.") });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [uid, academyParam, noticeParam, alertParam, retryTick, loadList, refreshUnread]);

  const openNotice = (n: ParentNoticeItem) => {
    openedFromListRef.current = true;
    router.push(`/parent/notices?academy=${encodeURIComponent(n.academyId)}&notice=${encodeURIComponent(n.id)}`);
  };

  const backToList = () => {
    // 벨·앱 안 알림으로 온 공지(`at`)에서 뒤로 가면 앞서 본 공지가 나온다
    const goBack = openedFromListRef.current && !alertParam;
    openedFromListRef.current = false;
    if (goBack) router.back();
    else router.replace("/parent/notices");
  };

  const loadMore = async (cursor: NoticeCursor) => {
    const seq = listSeqRef.current;
    setMoreBusy(true);
    try {
      const next = await listParentNotices({ cursor });
      if (seq !== listSeqRef.current) return;
      setList((s) => {
        if (!s.data) return s;
        const have = new Set([...s.data.pinned, ...s.data.items].map(parentNoticeKey));
        const added = next.items.filter((n) => !have.has(parentNoticeKey(n)));
        return { ...s, error: null, data: { ...s.data, items: [...s.data.items, ...added], nextCursor: next.nextCursor } };
      });
    } catch (e) {
      if (seq === listSeqRef.current) {
        setList((s) => ({ ...s, error: noticeErrorMessage(e, "공지를 더 불러오지 못했어요.") }));
      }
    } finally {
      setMoreBusy(false);
    }
  };

  const profile = useMemo(
    () =>
      buildDashboardHeaderProfile(
        authProfile,
        header
          ? {
              displayName: header.displayName,
              phone: header.phone,
              googleLinked: header.googleLinked,
              googleEmail: header.googleEmail,
            }
          : undefined,
      ),
    [authProfile, header],
  );

  const data = list.data;
  const shownDetail = detail && detail.key === detailKey ? detail : null;

  return (
    <div className="min-h-[100dvh] bg-background px-4 pb-28">
      <div className="mx-auto max-w-lg">
        <DashboardRoleHeader
          title="학부모 공지"
          affiliationLabel={academyLabelForGreeting(header?.academyName, header?.academyId)}
          includeSettingsAction
          onSettingsAction={() => router.push("/parent/settings")}
          onHomeAction={() => router.push("/")}
          onBellClickAction={() => setNotificationsOpen(true)}
          bellBadgeCount={bell.count}
          bottomTabs={bottomTabs}
          onLogoutAction={() => void onLogout()}
          logoutBusy={logoutBusy}
          profile={profile}
        />

        {detailKey ? (
          <section className="mt-[26px]" aria-label="공지 내용">
            <button type="button" onClick={backToList} className="mb-3 text-xs font-medium text-neutral-600" data-notice-back>
              ‹ 공지 목록
            </button>
            {!shownDetail || shownDetail.status === "loading" ? (
              <p className={`py-12 text-center text-sm text-neutral-500 ${glassCard}`}>불러오는 중…</p>
            ) : shownDetail.status === "error" ? (
              <div className={`px-5 py-10 text-center ${glassCard}`}>
                <p className="break-keep text-sm text-neutral-600" role="alert">
                  {shownDetail.message}
                </p>
                <button
                  type="button"
                  onClick={() => setRetryTick((t) => t + 1)}
                  className="mt-4 rounded-[8px] border border-neutral-300/80 bg-white/70 px-4 py-2 text-xs font-medium text-neutral-800"
                >
                  다시 시도
                </button>
              </div>
            ) : (
              <article className={`p-4 ${glassCard}`} data-notice-detail={shownDetail.notice.id}>
                <h2 className="break-words text-base font-semibold text-foreground">{shownDetail.notice.title}</h2>
                <NoticeMeta notice={shownDetail.notice} />
                {shownDetail.notice.childNames.length > 0 ? (
                  <p className="mt-1 text-[11px] text-neutral-500">자녀 · {shownDetail.notice.childNames.join(", ")}</p>
                ) : null}
                <div className="mt-3 border-t border-neutral-200/80 pt-3 dark:border-white/10">
                  <NoticeBody body={shownDetail.notice.body} />
                </div>
              </article>
            )}
          </section>
        ) : (
          <section className="mt-[26px]" aria-label="공지 목록">
            <div className="mb-1 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">공지</h2>
              <button
                type="button"
                onClick={() => void loadList()}
                disabled={list.busy || !uid}
                className="rounded-[8px] border border-neutral-300/80 bg-white/70 px-3 py-2 text-[11px] font-medium text-neutral-800 disabled:opacity-50"
              >
                {list.busy ? "불러오는 중…" : "새로고침"}
              </button>
            </div>
            <p className="mb-3 break-keep text-[11px] text-neutral-500">공지를 열면 학원에 읽음으로 표시돼요.</p>

            {list.error ? (
              <p className="mb-2 break-keep rounded-2xl bg-red-500/10 px-3 py-2 text-center text-xs text-red-800" role="alert">
                {list.error}
              </p>
            ) : null}

            {!data ? (
              list.busy ? (
                <p className={`py-12 text-center text-sm text-neutral-500 ${glassCard}`}>불러오는 중…</p>
              ) : null
            ) : data.accountStatus === "pending_approval" ? (
              <p className={`break-keep px-5 py-12 text-center text-sm text-neutral-500 ${glassCard}`}>
                학원에서 연결을 확인하면 공지가 보입니다.
              </p>
            ) : data.pinned.length + data.items.length === 0 && !data.nextCursor ? (
              <p className={`break-keep px-5 py-12 text-center text-sm text-neutral-500 ${glassCard}`}>받은 공지가 없어요.</p>
            ) : (
              <>
                <ul className="space-y-2">
                  {[...data.pinned, ...data.items].map((n) => (
                    <NoticeCard key={parentNoticeKey(n)} notice={n} onOpen={() => openNotice(n)} />
                  ))}
                </ul>
                {data.nextCursor ? (
                  <button
                    type="button"
                    onClick={() => void loadMore(data.nextCursor!)}
                    disabled={moreBusy}
                    className="mt-3 w-full rounded-2xl border border-neutral-300/70 bg-white/60 py-2.5 text-xs font-medium text-neutral-700 disabled:opacity-50"
                  >
                    {moreBusy ? "불러오는 중…" : "더 보기"}
                  </button>
                ) : null}
              </>
            )}
          </section>
        )}

        <DashboardNotificationsModal
          open={notificationsOpen}
          onClose={() => setNotificationsOpen(false)}
          heading="알림"
          items={bell.items}
          emptyLabel={bell.error ?? "표시할 알림이 없습니다."}
          onDeleteItem={(id) => void bell.deleteItem(id)}
          onDeleteAll={() => void bell.deleteAllItems()}
        />
      </div>
      <DashboardBottomScrim />
      {logoutModal}
    </div>
  );
}
