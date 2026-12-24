"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TargetPicker } from "@/components/academy/target-picker";
import { NightSendWarning, NoticeConfirmDialog } from "@/components/notice/notice-confirm-dialog";
import { ModalPortal } from "@/components/ui/modal-portal";
import { SlideSwitch } from "@/components/ui/slide-switch";
import {
  initialTarget,
  isPresetClassMissing,
  previewTarget,
  type TargetKind,
  type TargetValue,
} from "@/lib/academy/target-selection";
import {
  getNoticeTargets,
  getStaffNotice,
  isNotFound,
  isPermissionDenied,
  isUnknownOutcome,
  noticeErrorMessage,
  noticeErrorReason,
  publishNotice,
  updateNotice,
  type NoticeTargets,
} from "@/lib/notice/notice-api";
import { isNightSendTime, NOTICE_BODY_MAX, NOTICE_TITLE_MAX } from "@/lib/notice/notice-format";
import { useBodyScrollLock } from "@/lib/ui/use-body-scroll-lock";

/** 홍보 글 안내(결정 8 문구) */
const AD_HINT =
  "공지는 수업·운영 안내에 써 주세요. 할인·모집 같은 홍보 글은 받는 분의 광고 수신 동의가 필요할 수 있어요.";

const inputClass =
  "w-full rounded-2xl border border-neutral-300/60 bg-white/50 px-4 py-2.5 text-sm text-foreground shadow-inner outline-none focus:border-[#4a90e2]/50 focus:bg-white/70 dark:border-white/12 dark:bg-white/[0.08]";
const sectionClass = "space-y-2 rounded-2xl border border-neutral-200/80 bg-white/40 p-3 dark:border-white/10 dark:bg-white/[0.04]";

function SheetFrame({
  title,
  busy,
  onCloseAction,
  footer,
  children,
}: {
  title: string;
  busy: boolean;
  onCloseAction: () => void;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  useBodyScrollLock(true);
  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[170] flex flex-col bg-background"
        role="dialog"
        aria-modal="true"
        aria-labelledby="notice-compose-title"
      >
        <header className="shrink-0 border-b border-neutral-200/80 px-4 pb-3 pt-[max(1rem,env(safe-area-inset-top))]">
          <div className="mx-auto flex max-w-lg items-center justify-between gap-2">
            <h1 id="notice-compose-title" className="min-w-0 truncate text-lg font-semibold text-foreground">
              {title}
            </h1>
            <button
              type="button"
              onClick={onCloseAction}
              disabled={busy}
              className="shrink-0 text-sm text-neutral-500 hover:text-foreground disabled:opacity-40"
              data-notice-compose-close
            >
              닫기
            </button>
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-lg space-y-3 px-4 py-4">{children}</div>
        </main>
        <footer className="shrink-0 border-t border-neutral-200/80 px-4 pb-sheet-4 pt-3">
          <div className="mx-auto max-w-lg">{footer}</div>
        </footer>
      </div>
    </ModalPortal>
  );
}

function TitleBodyFields({
  title,
  body,
  busy,
  onTitle,
  onBody,
}: {
  title: string;
  body: string;
  busy: boolean;
  onTitle: (v: string) => void;
  onBody: (v: string) => void;
}) {
  return (
    <section className={sectionClass}>
      <label className="block">
        <span className="mb-1 flex justify-between text-xs font-medium text-neutral-600">
          <span>제목</span>
          <span className="text-neutral-400">
            {title.length}/{NOTICE_TITLE_MAX}
          </span>
        </span>
        <input
          value={title}
          onChange={(e) => onTitle(e.target.value)}
          maxLength={NOTICE_TITLE_MAX}
          disabled={busy}
          className={inputClass}
          data-notice-title
        />
      </label>
      <label className="block">
        <span className="mb-1 flex justify-between text-xs font-medium text-neutral-600">
          <span>본문</span>
          <span className="text-neutral-400">
            {body.length.toLocaleString("ko-KR")}/{NOTICE_BODY_MAX.toLocaleString("ko-KR")}
          </span>
        </span>
        <textarea
          value={body}
          onChange={(e) => onBody(e.target.value)}
          maxLength={NOTICE_BODY_MAX}
          rows={10}
          disabled={busy}
          className={`${inputClass} resize-y leading-relaxed`}
          data-notice-body-input
        />
      </label>
    </section>
  );
}

function ErrorText({ message }: { message: string | null }) {
  return message ? (
    <p className="mb-2 break-keep rounded-2xl bg-red-500/10 px-3 py-2 text-center text-xs text-red-800" role="alert">
      {message}
    </p>
  ) : null;
}

const primaryButton =
  "w-full rounded-2xl bg-[#222] py-3 text-sm font-medium text-white disabled:opacity-40 dark:bg-neutral-100 dark:text-neutral-950";

/**
 * 새 공지 — `noticeId`는 시트를 열 때 한 번 만들고, 거절·시간 초과 뒤에도 그대로 쓴다(글이 두 개 게시되지 않게).
 * 게시 결과를 모른 채 닫으면 `onCloseAction(true)`로 목록을 다시 불러오게 한다.
 */
export function NoticeCreateSheet({
  academyId,
  manager,
  preset,
  onCloseAction,
  onPublishedAction,
  onOpenExistingAction,
}: {
  academyId: string;
  /** 원장·공지 권한 — 전체 대상·고정 */
  manager: boolean;
  preset?: { classId?: string; title?: string };
  onCloseAction: (reload: boolean) => void;
  onPublishedAction: () => void;
  onOpenExistingAction: (noticeId: string, message: string) => void;
}) {
  const noticeIdRef = useRef<string>(crypto.randomUUID());
  const unknownRef = useRef(false);
  const [targets, setTargets] = useState<NoticeTargets | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // 휴강에서 온 작성(`preset.classId`)은 "전체"로 시작하지 않는다
  const [value, setValue] = useState<TargetValue>(() => initialTarget(manager, preset?.classId, null));
  const [title, setTitle] = useState(preset?.title ?? "");
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"publish" | "discard" | null>(null);
  const kinds: TargetKind[] = manager ? ["all", "class", "student"] : ["class", "student"];
  const presetClassRef = useRef(preset?.classId);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const data = await getNoticeTargets(academyId);
      setTargets(data);
      const classId = presetClassRef.current;
      if (classId) setValue(initialTarget(manager, classId, data.classes));
    } catch (e) {
      setLoadError(
        isPermissionDenied(e) ? "담당 반이 없어 공지를 쓸 수 없어요." : noticeErrorMessage(e, "원생 목록을 불러오지 못했어요."),
      );
    }
  }, [academyId, manager]);

  useEffect(() => {
    void load();
  }, [load]);

  const presetClassMissing = isPresetClassMissing(preset?.classId, targets?.classes ?? null);
  const preview = useMemo(() => previewTarget(targets?.students ?? [], value), [targets, value]);
  const pinAllowed = manager && value.kind !== "student";
  const ready = Boolean(targets) && title.trim() !== "" && body.trim() !== "" && preview.students.length > 0;

  const close = () => {
    if (title.trim() || body.trim()) setConfirm("discard");
    else onCloseAction(unknownRef.current);
  };

  const publish = async () => {
    setBusy(true);
    setError(null);
    const noticeId = noticeIdRef.current;
    try {
      await publishNotice({
        academyId,
        noticeId,
        title,
        body,
        target: {
          kind: value.kind,
          classIds: value.kind === "class" ? value.classIds : [],
          studentIds: value.kind === "student" ? preview.students.map((s) => s.id) : [],
          includeOnLeave: value.includeOnLeave,
        },
        pinned: pinAllowed && pinned,
      });
      onPublishedAction();
      return;
    } catch (e) {
      if (noticeErrorReason(e) === "already_published") {
        try {
          await getStaffNotice(academyId, noticeId, false);
          onOpenExistingAction(noticeId, noticeErrorMessage(e, "이미 게시된 공지예요."));
          return;
        } catch (lookup) {
          if (isNotFound(lookup)) {
            noticeIdRef.current = crypto.randomUUID();
            unknownRef.current = false;
            setError("삭제된 공지예요. 다시 [게시]하면 새 공지로 올라가요.");
          } else setError(noticeErrorMessage(lookup, "게시 결과를 확인하지 못했어요. 목록에서 확인해 주세요."));
        }
      } else if (isUnknownOutcome(e)) {
        unknownRef.current = true;
        setError("게시 결과를 확인하지 못했어요. 다시 [게시]를 눌러도 두 번 올라가지 않아요.");
      } else setError(noticeErrorMessage(e, "게시하지 못했어요."));
    }
    setBusy(false);
    setConfirm(null);
  };

  return (
    <SheetFrame
      title="새 공지"
      busy={busy}
      onCloseAction={close}
      footer={
        <>
          <ErrorText message={error} />
          {targets ? (
            <p className="mb-2 text-center text-[11px] text-neutral-500" data-notice-target-summary>
              받는 원생 {preview.students.length}명 · 학부모 {preview.parentCount}명
              {preview.unconnected.length > 0 ? ` · 앱 미연결 원생 ${preview.unconnected.length}명` : ""}
            </p>
          ) : null}
          <button
            type="button"
            disabled={!ready || busy}
            onClick={() => setConfirm("publish")}
            className={primaryButton}
            data-notice-publish
          >
            게시
          </button>
        </>
      }
    >
      <p className="break-keep rounded-2xl bg-sky-500/10 px-3 py-2 text-xs text-sky-950 dark:text-sky-100">{AD_HINT}</p>

      {loadError ? (
        <div className="rounded-2xl bg-red-500/10 px-3 py-3 text-center text-xs text-red-800" role="alert">
          <p className="break-keep">{loadError}</p>
          <button type="button" className="mt-1 underline" onClick={() => void load()}>
            다시 시도
          </button>
        </div>
      ) : null}

      <section className={sectionClass}>
        <h2 className="text-xs font-semibold text-foreground">받는 대상</h2>
        {presetClassMissing ? (
          <p
            className="break-keep rounded-xl bg-amber-500/12 px-3 py-2 text-xs text-amber-950"
            role="status"
            data-notice-preset-missing
          >
            휴강한 반이 종강했거나 없어서 고르지 못했어요. 받는 대상을 골라 주세요.
          </p>
        ) : null}
        {targets ? (
          <TargetPicker
            students={targets.students}
            classes={targets.classes}
            value={value}
            onChangeAction={setValue}
            allowedKinds={kinds}
            disabled={busy}
          />
        ) : loadError ? null : (
          <p className="py-6 text-center text-xs text-neutral-500">불러오는 중…</p>
        )}
      </section>

      <TitleBodyFields title={title} body={body} busy={busy} onTitle={setTitle} onBody={setBody} />

      {pinAllowed ? (
        <section className={`${sectionClass} flex items-center justify-between gap-3`}>
          <span className="min-w-0 text-xs text-neutral-700">
            상단 고정
            <span className="mt-0.5 block break-keep text-[11px] text-neutral-500">
              고정하는 동안 새로 들어온 원생의 학부모에게도 보여요. 10개까지.
            </span>
          </span>
          <SlideSwitch checked={pinned} onCheckedChangeAction={setPinned} disabled={busy} ariaLabel="상단 고정" />
        </section>
      ) : null}

      {confirm === "publish" ? (
        <NoticeConfirmDialog
          title="공지를 게시할까요?"
          confirmLabel="게시하기"
          busy={busy}
          onConfirmAction={() => void publish()}
          onCloseAction={() => setConfirm(null)}
        >
          <p>
            원생 {preview.students.length}명 · 학부모 {preview.parentCount}명에게 알림이 가요.
          </p>
          {preview.parentCount === 0 ? (
            <p>지금 받을 수 있는 학부모가 없어요. 나중에 연결하면 앱에서 볼 수 있어요.</p>
          ) : null}
          {preview.unconnected.length > 0 ? (
            <div className="rounded-xl bg-neutral-500/10 px-3 py-2 text-xs text-neutral-700" data-notice-unconnected>
              <p className="font-medium">앱 미연결 원생 {preview.unconnected.length}명</p>
              <p className="mt-1 max-h-32 overflow-y-auto">{preview.unconnected.map((s) => s.name).sort((a, b) => a.localeCompare(b, "ko")).join(", ")}</p>
            </div>
          ) : null}
          {isNightSendTime(Date.now()) ? <NightSendWarning /> : null}
        </NoticeConfirmDialog>
      ) : null}
      {confirm === "discard" ? (
        <NoticeConfirmDialog
          title="작성을 그만할까요?"
          confirmLabel="닫기"
          onConfirmAction={() => onCloseAction(unknownRef.current)}
          onCloseAction={() => setConfirm(null)}
        >
          <p>쓴 내용은 저장되지 않아요.</p>
        </NoticeConfirmDialog>
      ) : null}
    </SheetFrame>
  );
}

/**
 * 제목·본문 수정(결정 6) — 기본은 알림 없이. [다시 알리기]를 켜면 모두에게 다시 알리고 읽음을 새로 센다.
 * `requestIdRef`는 화면이 보관 — 결과를 모르면 같은 값, 성공하거나 글을 다시 불러온 뒤에는 새 값.
 */
export function NoticeEditSheet({
  academyId,
  notice,
  requestId,
  onCloseAction,
  onSavedAction,
}: {
  academyId: string;
  notice: { id: string; title: string; body: string };
  requestId: { get: () => string; clear: () => void };
  onCloseAction: (reload: boolean) => void;
  onSavedAction: (renotified: boolean) => void;
}) {
  const [title, setTitle] = useState(notice.title);
  const [body, setBody] = useState(notice.body);
  const [renotify, setRenotify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const unknownRef = useRef(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const base = { academyId, noticeId: notice.id, title, body };
      await updateNotice(renotify ? { ...base, renotify: true, requestId: requestId.get() } : { ...base, renotify: false });
      if (renotify) requestId.clear();
      onSavedAction(renotify);
      return;
    } catch (e) {
      if (noticeErrorReason(e) === "stale_update") setStale(true);
      if (isUnknownOutcome(e)) {
        unknownRef.current = true;
        setError("저장 결과를 확인하지 못했어요. 다시 [저장]을 눌러 주세요.");
      } else setError(noticeErrorMessage(e, "저장하지 못했어요."));
    }
    setBusy(false);
    setConfirm(false);
  };

  const reload = async () => {
    setBusy(true);
    try {
      const { notice: latest } = await getStaffNotice(academyId, notice.id, false);
      setTitle(latest.title);
      setBody(latest.body);
      requestId.clear();
      setStale(false);
      setError(null);
    } catch (e) {
      setError(noticeErrorMessage(e, "공지를 불러오지 못했어요."));
    }
    setBusy(false);
  };

  return (
    <SheetFrame
      title="공지 수정"
      busy={busy}
      onCloseAction={() => onCloseAction(unknownRef.current || stale)}
      footer={
        <>
          <ErrorText message={error} />
          {stale ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void reload()}
              className="mb-2 w-full rounded-2xl border border-neutral-300/70 py-2.5 text-xs font-medium text-neutral-700"
            >
              최신 글 불러오기
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy || !title.trim() || !body.trim()}
            onClick={() => (renotify ? setConfirm(true) : void save())}
            className={primaryButton}
            data-notice-save
          >
            {busy && !confirm ? "저장 중…" : "저장"}
          </button>
        </>
      }
    >
      <p className="break-keep text-[11px] text-neutral-500">받는 대상은 바꿀 수 없어요. 바꾸려면 새 공지를 써 주세요.</p>
      <TitleBodyFields title={title} body={body} busy={busy} onTitle={setTitle} onBody={setBody} />
      <section className={`${sectionClass} flex items-center justify-between gap-3`}>
        <span className="min-w-0 text-xs text-neutral-700">
          학부모에게 다시 알리기
          <span className="mt-0.5 block break-keep text-[11px] text-neutral-500">
            끄면 알림 없이 &lsquo;수정됨&rsquo;으로 바뀌어요. 켜면 모두에게 다시 알리고 읽음을 새로 세요(하루 3번까지).
          </span>
        </span>
        <SlideSwitch checked={renotify} onCheckedChangeAction={setRenotify} disabled={busy} ariaLabel="학부모에게 다시 알리기" />
      </section>

      {confirm ? (
        <NoticeConfirmDialog
          title="수정하고 다시 알릴까요?"
          confirmLabel="저장하고 알리기"
          busy={busy}
          onConfirmAction={() => void save()}
          onCloseAction={() => setConfirm(false)}
        >
          <p>대상 학부모 모두에게 다시 알림이 가고, 읽음은 새로 세요.</p>
          {isNightSendTime(Date.now()) ? <NightSendWarning /> : null}
        </NoticeConfirmDialog>
      ) : null}
    </SheetFrame>
  );
}
