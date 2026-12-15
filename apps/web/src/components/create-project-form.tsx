"use client";

import { useActionState } from "react";
import { Loader2, Plus } from "lucide-react";
import { createProject } from "@/app/studio/actions";
import { Button, FormError, Input, Label } from "./ui";

export function CreateProjectForm() {
  const [state, action, pending] = useActionState(createProject, {});
  return (
    <form action={action} className="space-y-4">
      <div>
        <Label htmlFor="name">Project name</Label>
        <Input id="name" name="name" maxLength={120} placeholder="e.g. Orbital Mechanics Lab" required />
      </div>
      <div>
        <Label htmlFor="description">What are you building? (optional)</Label>
        <textarea
          id="description"
          name="description"
          maxLength={2000}
          rows={3}
          placeholder="A short description to help you recognise the project later."
          className="w-full resize-none rounded-md border border-line bg-surface px-3 py-2 text-sm text-fg placeholder:text-faint focus:border-ember/60 focus:outline-none"
        />
      </div>
      <FormError message={state.error} />
      <Button type="submit" variant="primary" disabled={pending}>
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
        Create project
      </Button>
    </form>
  );
}
