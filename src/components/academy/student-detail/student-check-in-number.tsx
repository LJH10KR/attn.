"use client";

import { FirebaseError } from "firebase/app";
import { collection, getDocs, limit, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useCallback, useEffect, useState } from "react";
import { academyPath } from "@/lib/firebase/attn-schema";
import { getFirebaseDb, getFirebaseFunctions } from "@/lib/firebase/client-app";

/**
 * 학생 상세 정보 탭의 출첵번호(3-D) — **원장·전체설정 권한만**(호출한 쪽이 권한을 확인해 이 컴포넌트를 올린다. 규칙도 번호표를
 * 그 권한만 읽게 한다). 번호는 학생 문서가 아니라 번호표(`checkInNumbers`)에 있어 선생님은 볼 수 없다.
 * [재발급]은 분실 때 새 무작위 번호 — 선생님이 번호를 지정·수정하는 기능은 없다.
 */
export function StudentCheckInNumber({ academyId, studentId, studentName }: { academyId: string; studentId: string; studentName: string }) {
  const [number, setNumber] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const snap = await getDocs(
        query(collection(getFirebaseDb(), `${academyPath(academyId)}/checkInNumbers`), where("studentId", "==", studentId), limit(1)),
      );
      setNumber(snap.empty ? null : snap.docs[0]!.id);
    } catch {
      setNumber(undefined);
      setMessage("출첵번호를 불러오지 못했습니다.");
    }
  }, [academyId, studentId]);

  useEffect(() => {
    setNumber(undefined);
    setMessage(null);
    void load();
  }, [load]);

  const reissue = async () => {
    const creating = number === null;
    if (!creating && !window.confirm(`${studentName} 학생의 출첵번호를 새로 만들까요? 지금 번호는 더 이상 쓸 수 없고, 학부모 앱에도 새 번호가 보입니다.`)) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await httpsCallable(getFirebaseFunctions(), "reissueCheckInNumber")({ academyId, studentId });
      const next = (res.data as { number?: string }).number;
      setNumber(typeof next === "string" ? next : number);
      setMessage(creating ? "출첵번호를 만들었어요." : "새 출첵번호로 바꿨어요.");
    } catch (err) {
      setMessage(err instanceof FirebaseError && err.message ? err.message : "출첵번호를 바꾸지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center justify-between gap-3 text-xs" data-student-check-in-number>
      <dt className="shrink-0 text-neutral-500">출첵번호</dt>
      <dd className="flex min-w-0 items-center gap-2 text-right text-foreground">
        {number === undefined ? (
          <span className="text-neutral-400">{message ?? "불러오는 중…"}</span>
        ) : (
          <>
            <span className={number ? "text-sm font-semibold tracking-widest" : "text-neutral-500"}>{number ?? "번호 없음"}</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => void reissue()}
              className="shrink-0 rounded-lg border border-neutral-300/80 px-2 py-1 text-[11px] font-medium disabled:opacity-50"
            >
              {number ? "재발급" : "번호 만들기"}
            </button>
          </>
        )}
      </dd>
      {message && number !== undefined ? <span className="sr-only" role="status">{message}</span> : null}
    </div>
  );
}
