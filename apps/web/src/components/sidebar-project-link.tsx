"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "./ui";

export function SidebarProjectLink({ id, name }: { id: string; name: string }) {
  const active = usePathname() === `/studio/${id}`;
  return (
    <Link
      href={`/studio/${id}`}
      aria-current={active ? "page" : undefined}
      className={cx(
        "block truncate rounded-md px-2 py-1.5 text-xs",
        active ? "bg-ember-soft text-fg" : "text-muted hover:bg-raised hover:text-fg",
      )}
    >
      {name}
    </Link>
  );
}
