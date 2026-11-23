import { ChevronDown, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useId, useState } from 'react';

import type { WalkthroughCase } from '../../types/diff';
import { callPathTarget } from '../../utils/walkthrough';
import { useDiffLineLinks } from '../contexts/DiffLineLinkContext';
import type { WalkthroughPlaybackAction } from '../utils/walkthroughPlayback';

interface WalkthroughBarProps {
  cases: readonly WalkthroughCase[];
  caseIndex: number;
  index: number;
  shown: boolean;
  isMobile?: boolean;
  onPlay: (action: WalkthroughPlaybackAction) => void;
  onClose: () => void;
}

const BUTTON_CLASS =
  'inline-flex items-center gap-0.5 rounded-md border border-github-border px-2 py-0.5 text-xs text-github-text-primary hover:bg-github-bg-tertiary disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent';

// The root font size follows the font size setting, so rem-based sizes would shrink below 44px.
const TOUCH_TARGET_CLASS = 'min-h-[44px] min-w-[44px]';

const LABEL_CLASS = 'font-semibold text-github-text-secondary';

function CallPathEntry({ entry, isMobile }: { entry: string; isMobile: boolean }) {
  const links = useDiffLineLinks();
  const target = callPathTarget(entry);
  const file = target && links?.resolve(target.file);
  if (!links || !target || !file) return <span className="font-mono">{entry}</span>;
  return (
    <button
      type="button"
      title={`Go to ${entry}`}
      onClick={(event) => links.open({ ...target, file }, event.currentTarget)}
      className={`cursor-pointer font-mono text-sky-400 hover:text-sky-300 underline underline-offset-4 ${isMobile ? `${TOUCH_TARGET_CLASS} inline-flex items-center` : ''}`}
    >
      {entry}
    </button>
  );
}

function StepValues({ label, values }: { label: string; values?: Record<string, string> }) {
  if (!values) return null;
  return (
    <>
      <dt className={LABEL_CLASS}>{label}</dt>
      <dd className="min-w-0">
        <ul aria-label={label} className="flex flex-wrap gap-x-3 gap-y-0.5">
          {Object.entries(values).map(([name, value]) => (
            <li key={name} className="font-mono break-all text-github-text-primary">
              {name} = {value}
            </li>
          ))}
        </ul>
      </dd>
    </>
  );
}

export function WalkthroughBar({
  cases,
  caseIndex,
  index,
  shown,
  isMobile = false,
  onPlay,
  onClose,
}: WalkthroughBarProps) {
  const [folded, setFolded] = useState(false);
  const detailsId = useId();
  const walkthroughCase = cases[caseIndex];
  const step = walkthroughCase?.steps[index];
  if (!walkthroughCase || !step) return null;
  const { steps, setup } = walkthroughCase;
  const { callPath, variables, stateChanges, error } = step;
  const buttonClass = isMobile
    ? `${BUTTON_CLASS} ${TOUCH_TARGET_CLASS} justify-center`
    : BUTTON_CLASS;
  const location = `${step.file}:${step.line}${step.endLine === undefined ? '' : `-${step.endLine}`}`;

  return (
    <div
      role="region"
      aria-label="따라가기"
      data-walkthrough-bar
      className={`shrink-0 flex ${isMobile ? 'flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1' : 'items-start gap-3 px-4 py-2'} text-sm bg-github-bg-secondary border-b border-github-border border-l-4 ${error ? 'border-l-[var(--color-walkthrough-error-border)]' : 'border-l-[var(--color-walkthrough-step-border)]'}`}
    >
      <div
        className={
          isMobile
            ? 'min-w-0 flex-1 flex items-center gap-2'
            : 'shrink-0 flex flex-col items-start gap-0.5 pt-0.5'
        }
      >
        {isMobile ? (
          <button
            type="button"
            aria-label="따라가기 설명"
            aria-expanded={!folded}
            aria-controls={detailsId}
            title={folded ? '설명 펴기' : '설명 접기'}
            className={`${TOUCH_TARGET_CLASS} -ml-1 inline-flex items-center gap-1 px-1 text-xs font-semibold text-github-text-primary`}
            onClick={() => setFolded(!folded)}
          >
            따라가기
            <ChevronDown size={16} className={folded ? '' : 'rotate-180'} />
          </button>
        ) : (
          <span className="text-xs font-semibold text-github-text-primary">따라가기</span>
        )}
        {cases.length > 1 && (
          <select
            aria-label="경우"
            value={caseIndex}
            onChange={(event) =>
              onPlay({ type: 'selectCase', caseIndex: Number(event.target.value) })
            }
            className={`max-w-48 truncate rounded-md border border-github-border bg-github-bg-primary px-1 py-0.5 text-xs text-github-text-primary ${isMobile ? `${TOUCH_TARGET_CLASS} shrink` : ''}`}
          >
            {cases.map((item, itemIndex) => (
              <option key={itemIndex} value={itemIndex}>
                {item.title ?? `경우 ${itemIndex + 1}`}
              </option>
            ))}
          </select>
        )}
        <span className="text-xs tabular-nums text-github-text-secondary">
          {index + 1} / {steps.length}
        </span>
      </div>
      <div
        id={detailsId}
        hidden={isMobile && folded}
        className={
          isMobile
            ? 'order-last basis-full min-w-0 max-h-[35dvh] overflow-y-auto pb-1'
            : 'min-w-0 flex-1'
        }
      >
        {setup !== undefined && (
          <p className="mb-0.5 text-xs text-github-text-secondary break-words">
            <span className="mr-1.5 font-semibold">처음 상태</span>
            <span>{setup}</span>
          </p>
        )}
        <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-github-text-muted">
          <span className="font-mono">{location}</span>
          {error && (
            <span className="font-semibold text-[var(--color-walkthrough-error-border)]">
              오류로 끝나는 단계
            </span>
          )}
          {!shown && <span className="text-github-warning">diff 에 안 보이는 줄</span>}
        </p>
        <p className="text-github-text-primary break-words">{step.description}</p>
        {(callPath || variables || stateChanges) && (
          <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 text-xs">
            {callPath && (
              <>
                <dt className={LABEL_CLASS}>호출 경로</dt>
                <dd className="min-w-0">
                  <ol aria-label="호출 경로" className="flex flex-wrap gap-x-1.5 gap-y-0.5">
                    {callPath.map((entry, entryIndex) => (
                      <li
                        key={entryIndex}
                        className="break-all after:ml-1.5 after:text-github-text-muted after:content-['→'] last:after:content-none"
                      >
                        <CallPathEntry entry={entry} isMobile={isMobile} />
                      </li>
                    ))}
                  </ol>
                </dd>
              </>
            )}
            <StepValues label="변수" values={variables} />
            <StepValues label="바뀌는 상태" values={stateChanges} />
          </dl>
        )}
      </div>
      <div className="shrink-0 flex items-center gap-1">
        <button
          type="button"
          aria-label="이전 단계"
          className={buttonClass}
          disabled={index === 0}
          onClick={() => onPlay({ type: 'previous' })}
        >
          <ChevronLeft size={14} />
          이전
        </button>
        <button
          type="button"
          aria-label="다음 단계"
          className={buttonClass}
          disabled={index === steps.length - 1}
          onClick={() => onPlay({ type: 'next' })}
        >
          다음
          <ChevronRight size={14} />
        </button>
        <button
          type="button"
          aria-label="따라가기 닫기"
          title="따라가기 닫기"
          className={`ml-1 p-1 text-github-text-muted hover:text-github-text-primary ${isMobile ? `${TOUCH_TARGET_CLASS} inline-flex items-center justify-center` : ''}`}
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
