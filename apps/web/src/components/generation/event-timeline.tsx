"use client";

import { useEffect, useRef } from "react";
import type { GenerationEventView } from "@/lib/generation-types";
import { cx } from "../ui";

/** Persisted progress events, in sequence order, as they arrive. */
export function EventTimeline({ events, empty }: { events: GenerationEventView[]; empty: string }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [events.length]);

  if (events.length === 0) return <p className="text-faint">{empty}</p>;
  return (
    <div>
      <table className="w-full border-collapse">
        <tbody>
          {events.map((e) => (
            <tr key={e.seq} className="align-top">
              <td className="w-10 pr-2 text-right text-faint">{e.seq}</td>
              <td className="w-20 pr-3 text-faint">{new Date(e.createdAt).toLocaleTimeString("en-GB", { hour12: false })}</td>
              <td className={cx("w-44 pr-3", e.level === "error" ? "text-danger" : e.level === "warn" ? "text-warn" : "text-signal")}>{e.type}</td>
              <td className={cx("pr-3", e.level === "error" ? "text-danger" : "text-fg")}>
                {e.message}
                <EventDetails data={e.data} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div ref={end} />
    </div>
  );
}

function EventDetails({ data }: { data: Record<string, unknown> }) {
  const parts = Object.entries(data)
    .filter(([, v]) => v !== null && (typeof v !== "object" || Array.isArray(v)))
    .slice(0, 6)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.length : String(v)}`);
  const usage = data.usage as { inputTokens?: number; outputTokens?: number } | undefined;
  if (usage && typeof usage === "object") parts.push(`tokens=${usage.inputTokens ?? "?"}/${usage.outputTokens ?? "?"}`);
  if (parts.length === 0) return null;
  return <span className="ml-2 text-faint">{parts.join("  ")}</span>;
}
