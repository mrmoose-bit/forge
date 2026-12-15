"use server";

import { revalidatePath } from "next/cache";
import { isForgeError } from "@forge/shared";
import { requireUser } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { savePreference } from "@/lib/preferences";

export interface PreferenceFormState {
  error?: string;
  saved?: boolean;
}

export async function savePreferenceAction(_prev: PreferenceFormState, formData: FormData): Promise<PreferenceFormState> {
  const provider = String(formData.get("provider") ?? "");
  const model = String(formData.get("model") ?? "").trim();
  try {
    const user = await requireUser();
    await savePreference(user.id, { provider: provider || null, model: provider && model ? model : null });
  } catch (error) {
    if (isForgeError(error) && error.httpStatus < 500) {
      const issues = (error.details?.issues as Array<{ message: string }> | undefined)?.map((i) => i.message).join(" ");
      return { error: issues || error.message };
    }
    logger().error("settings.save_preference_failed", { error });
    return { error: "Could not save the preference." };
  }
  revalidatePath("/studio/settings");
  return { saved: true };
}
