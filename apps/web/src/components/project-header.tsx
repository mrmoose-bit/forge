"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { Check, Copy, Loader2, Pencil, Trash2, X } from "lucide-react";
import { deleteProject, duplicateProject, renameProject } from "@/app/studio/actions";
import { Button, FormError, Input } from "./ui";

export function ProjectHeader({ projectId, name }: { projectId: string; name: string }) {
  const [editing, setEditing] = useState(false);
  const [renameState, renameAction, renaming] = useActionState(
    async (prev: { error?: string }, data: FormData) => {
      const result = await renameProject(prev, data);
      if (!result.error) setEditing(false);
      return result;
    },
    {},
  );
  const [dupState, dupAction, duplicating] = useActionState(duplicateProject, {});
  const dialogRef = useRef<HTMLDialogElement>(null);

  return (
    <div className="flex min-w-0 items-center gap-2">
      {editing ? (
        <form action={renameAction} className="flex items-center gap-1.5">
          <input type="hidden" name="projectId" value={projectId} />
          <Input name="name" defaultValue={name} maxLength={120} required autoFocus className="h-7 w-64 text-xs" />
          <Button type="submit" disabled={renaming} aria-label="Save name" className="h-7 px-2">
            {renaming ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
          </Button>
          <Button type="button" onClick={() => setEditing(false)} aria-label="Cancel rename" className="h-7 px-2">
            <X className="size-3.5" />
          </Button>
          <FormError message={renameState.error} />
        </form>
      ) : (
        <>
          <h1 className="truncate text-sm font-semibold">{name}</h1>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="rounded p-1 text-faint hover:bg-raised hover:text-fg"
            aria-label="Rename project"
            title="Rename"
          >
            <Pencil className="size-3.5" />
          </button>
        </>
      )}

      <div className="ml-2 flex items-center gap-1">
        <form action={dupAction}>
          <input type="hidden" name="projectId" value={projectId} />
          <button
            type="submit"
            disabled={duplicating}
            className="rounded p-1 text-faint hover:bg-raised hover:text-fg disabled:opacity-50"
            aria-label="Duplicate project"
            title="Duplicate"
          >
            {duplicating ? <Loader2 className="size-3.5 animate-spin" /> : <Copy className="size-3.5" />}
          </button>
        </form>
        <button
          type="button"
          onClick={() => dialogRef.current?.showModal()}
          className="rounded p-1 text-faint hover:bg-danger/10 hover:text-danger"
          aria-label="Delete project"
          title="Delete"
        >
          <Trash2 className="size-3.5" />
        </button>
        {dupState.error ? <span className="text-xs text-danger">{dupState.error}</span> : null}
      </div>

      <DeleteDialog ref={dialogRef} projectId={projectId} name={name} />
    </div>
  );
}

function DeleteDialog({
  ref,
  projectId,
  name,
}: {
  ref: React.RefObject<HTMLDialogElement | null>;
  projectId: string;
  name: string;
}) {
  const [state, action, pending] = useActionState(deleteProject, {});
  const [typed, setTyped] = useState("");
  useEffect(() => {
    const dialog = ref.current;
    const reset = () => setTyped("");
    dialog?.addEventListener("close", reset);
    return () => dialog?.removeEventListener("close", reset);
  }, [ref]);

  return (
    <dialog
      ref={ref}
      className="m-auto w-full max-w-md rounded-xl border border-line bg-surface p-6 text-fg backdrop:bg-black/70"
    >
      <form action={action} className="space-y-4">
        <input type="hidden" name="projectId" value={projectId} />
        <h2 className="text-sm font-semibold">Delete project</h2>
        <p className="text-xs text-muted">
          This permanently deletes <span className="text-fg">{name}</span> with its files, blueprints, conversations,
          versions and build history. This cannot be undone. Type the project name to confirm.
        </p>
        <Input
          name="confirmation"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          aria-label="Project name confirmation"
          autoComplete="off"
        />
        <FormError message={state.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={() => ref.current?.close()}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={typed !== name || pending}>
            {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            Delete permanently
          </Button>
        </div>
      </form>
    </dialog>
  );
}
