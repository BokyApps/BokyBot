/**
 * H-90: the incident lessons log, shown with the project screen until U-43's digest view
 * exists. Each lesson says what happened, its root cause, the structural fix and the rule
 * or card that guards it. A lesson without a guard cannot be closed, and the Hub says so.
 *
 * Every field is model or owner text: rendered as React text children, never as HTML
 * (INV-21).
 */
import type { Lesson, LessonId, ProjectId } from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { visible } from "../shared/text.ts";

export interface LessonsClient {
  lessonList(params: {
    projectId?: ProjectId;
  }): Promise<{ lessons: readonly Lesson[] }>;
  lessonClose(params: { lessonId: LessonId }): Promise<{ lesson: Lesson }>;
}

export interface LessonsPanelProps {
  client: LessonsClient;
  /** Narrow the list to one project; absent shows the owner's whole digest. */
  projectId?: ProjectId | undefined;
}

const wraps = "min-w-0 wrap-anywhere";
const item =
  "rounded-card border border-border bg-surface p-3 flex flex-col gap-1 text-sm";

export function LessonsPanel({ client, projectId }: LessonsPanelProps) {
  const [lessons, setLessons] = useState<readonly Lesson[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [closing, setClosing] = useState<string | undefined>(undefined);

  useEffect(() => {
    let live = true;
    setError(undefined);
    client.lessonList(projectId === undefined ? {} : { projectId }).then(
      (result) => {
        if (live) setLessons(result.lessons);
      },
      () => {
        if (live) setError("The lessons could not be loaded.");
      },
    );
    return () => {
      live = false;
    };
  }, [client, projectId]);

  const close = async (lesson: Lesson) => {
    if (closing !== undefined) return;
    setClosing(lesson.id);
    setError(undefined);
    try {
      const result = await client.lessonClose({ lessonId: lesson.id });
      setLessons((current) =>
        current.map((item) =>
          item.id === result.lesson.id ? result.lesson : item,
        ),
      );
    } catch {
      setError("A lesson needs a linked rule or card before it can close.");
    } finally {
      setClosing(undefined);
    }
  };

  return (
    <section aria-label="Lessons" className="flex min-w-0 flex-col gap-2">
      <div>
        <h2 className="text-lg font-semibold">Lessons</h2>
        <p className="mt-1 text-sm text-muted">
          What an incident taught, and the rule or card that guards it.
        </p>
      </div>
      {error !== undefined ? (
        <p role="status" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {lessons.length === 0 ? (
        <p className="text-sm text-muted">No lessons yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {lessons.map((lesson) => (
            <li key={lesson.id} className={item}>
              <div className="flex items-start justify-between gap-2">
                <p className={`font-medium ${wraps}`} dir="auto">
                  {visible(lesson.whatHappened)}
                </p>
                <span className="shrink-0 text-xs text-muted">
                  {lesson.status}
                </span>
              </div>
              <p className={`text-xs text-muted ${wraps}`} dir="auto">
                Cause: {visible(lesson.rootCause)}
              </p>
              <p className={`text-xs text-muted ${wraps}`} dir="auto">
                Fix: {visible(lesson.structuralFix)}
              </p>
              <p className={`text-xs ${wraps}`} dir="auto">
                Guard: {lesson.guardRule ?? lesson.guardCardId ?? "none yet"}
              </p>
              {lesson.status === "open" ? (
                <button
                  type="button"
                  onClick={() => close(lesson)}
                  disabled={closing === lesson.id}
                  className="min-h-11 self-start rounded-card border border-border px-3 text-xs text-fg"
                >
                  Close lesson
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
