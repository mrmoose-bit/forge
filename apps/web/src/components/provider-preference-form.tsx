"use client";

import { useActionState, useState } from "react";
import { Loader2, Save } from "lucide-react";
import { savePreferenceAction } from "@/app/studio/settings/actions";
import { Button, FormError, Input, Label } from "./ui";

interface Option {
  id: string;
  label: string;
  defaultModel: string | null;
}

export function ProviderPreferenceForm({
  options,
  current,
}: {
  options: Option[];
  current: { provider: string | null; model: string | null };
}) {
  const [state, action, pending] = useActionState(savePreferenceAction, {});
  const [provider, setProvider] = useState(current.provider ?? "");
  const selected = options.find((o) => o.id === provider);

  return (
    <form action={action} className="space-y-4">
      <div>
        <Label htmlFor="provider">Default provider</Label>
        <select
          id="provider"
          name="provider"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
          className="h-9 w-full rounded-md border border-line bg-surface px-2 text-sm text-fg focus:border-ember/60 focus:outline-none"
        >
          <option value="">Server default</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <div>
        <Label htmlFor="model">Model (optional)</Label>
        <Input
          id="model"
          name="model"
          key={provider}
          defaultValue={provider === current.provider ? (current.model ?? "") : ""}
          disabled={!provider}
          maxLength={200}
          placeholder={selected?.defaultModel ? `Default: ${selected.defaultModel}` : "Provider default"}
        />
      </div>
      <p className="text-xs text-muted">
        Your choice is binding: if this provider is unavailable, requests fail with a clear error. FORGE never silently
        switches to another provider.
      </p>
      <FormError message={state.error} />
      {state.saved ? <p role="status" className="text-xs text-ok">Saved.</p> : null}
      <Button type="submit" variant="primary" disabled={pending}>
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
        Save preference
      </Button>
    </form>
  );
}
