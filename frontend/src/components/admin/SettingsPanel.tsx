"use client";

import { useEffect, useRef, useState } from "react";
import { useSettings, GlobalSettings } from "@/hooks/useSettings";
import { Save, Loader2, Eye, EyeOff, Megaphone, Clock, Info } from "lucide-react";
import AlertModal from "@/components/ui/AlertModal";
import { errorMessage } from "@/lib/errors";
import { validateServiceStartTime, validateSettingsInput } from "@/lib/adminValidation";
import { useUnsavedChanges } from "@/lib/unsavedChanges";
import { formatNoBusesSubMessage, resolveNoBusesMessage } from "@/lib/serviceMessages";
import { PASSENGER_BUS_START_TIME } from "@/config/passenger";
import { Field, SectionHeader } from "./SettingsSection";
import PassengerRoutesSettings from "./PassengerRoutesSettings";

export default function SettingsPanel() {
  const { settings, loading, error: loadError, saveSettings } = useSettings();
  const [overrides, setOverrides] = useState<Partial<GlobalSettings>>({});
  const draft = { ...settings, ...overrides };
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [alertMessage, setAlertMessage] = useState<string | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const changedFields = Object.fromEntries(Object.entries(overrides).filter(
    ([key, value]) => value !== settings[key as keyof GlobalSettings],
  )) as Partial<GlobalSettings>;
  const isDirty = Object.keys(changedFields).length > 0;
  useUnsavedChanges(isDirty);
  // Check the start time as it is edited; a stored legacy value does not block
  // saving other fields.
  const serviceStartTimeError = "serviceStartTime" in changedFields
    ? validateServiceStartTime(draft.serviceStartTime)
    : null;

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const set = <K extends keyof GlobalSettings>(k: K, v: GlobalSettings[K]) =>
    setOverrides(current => ({ ...current, [k]: v }));

  const handleSave = async () => {
    const validationError = serviceStartTimeError ?? validateSettingsInput(draft);
    if (validationError) {
      setAlertMessage(validationError);
      return;
    }
    setSaving(true);
    try {
      await saveSettings(changedFields);
      setOverrides({});
      setSaved(true);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setSaved(false), 3000);
    } catch (error: unknown) {
      setAlertMessage("Failed to save: " + errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64 gap-3 text-ui-quiet">
        <Loader2 className="w-5 h-5 animate-spin" />
        <span className="text-sm font-medium">Loading settings…</span>
      </div>
    );
  }

  if (loadError) {
    // Never present fallback defaults as the stored passenger copy.
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-2 px-6 text-center text-ui-danger" role="alert">
        <span className="text-sm font-semibold">{loadError}</span>
        <span className="text-xs text-ui-danger">Editing is unavailable until the current settings load. Check your connection or admin access.</span>
      </div>
    );
  }

  return (
    <div className="w-full max-w-2xl mx-auto p-4 md:p-6 flex flex-col gap-6 animate-slide-up">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-bold text-xl text-ui-ink">Settings</h2>
          <p className="text-xs text-ui-quiet mt-0.5">Changes apply live to the Passenger app</p>
        </div>
        <button
          onClick={handleSave}
          disabled={saving || !isDirty}
          aria-describedby="settings-save-status"
          className="min-h-11 flex items-center gap-2 px-4 py-3 rounded-xl bg-brand-accent text-ui-on-accent font-bold text-sm hover:bg-ui-accent-hover transition-colors shadow-lg disabled:opacity-50"
        >
          {saving
            ? <><Loader2 className="w-4 h-4 animate-spin" /> Saving…</>
            : saved
            ? <><span className="text-ui-success">✓</span> Saved!</>
            : <><Save className="w-4 h-4" /> {isDirty ? "Save changes" : "No changes"}</>
          }
        </button>
      </div>
      <p id="settings-save-status" className="sr-only" role="status" aria-live="polite">
        {saving ? "Saving settings" : saved ? "Settings saved" : isDirty ? "Unsaved settings changes" : "Settings unchanged"}
      </p>

      {/* Service hours and the no-buses copy are one message, edited together. */}
      <div className="bg-ui-paper border border-ui-line rounded-2xl p-5 flex flex-col gap-5">
        <SectionHeader icon={Clock} title="Service Hours & No-Bus Message" subtitle="What passengers see when no buses are running" />

        <div className="grid gap-5 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
          <Field controlId="setting-service-start-time" label="Service Start Time" hint='e.g. "6:30 am"'>
            <input
              id="setting-service-start-time"
              disabled={saving}
              type="text"
              value={draft.serviceStartTime}
              onChange={e => set("serviceStartTime", e.target.value)}
              placeholder="e.g. 6:30 am"
              aria-invalid={serviceStartTimeError ? true : undefined}
              aria-describedby={serviceStartTimeError ? "setting-service-start-time-error" : undefined}
              className="input-rc h-11"
            />
            {serviceStartTimeError && (
              <p id="setting-service-start-time-error" className="text-xs font-semibold text-ui-danger" role="alert">
                {serviceStartTimeError}
              </p>
            )}
          </Field>

          <Field controlId="setting-no-buses-headline" label="No Buses — Headline" hint='The bold line. e.g. "No buses running"'>
            <input
              id="setting-no-buses-headline"
              disabled={saving}
              value={draft.noBusesMessage}
              onChange={e => set("noBusesMessage", e.target.value)}
              placeholder="No buses running"
              className="input-rc h-11"
            />
          </Field>
        </div>

        <Field
          controlId="setting-no-buses-subtext"
          label="No Buses — Subtext"
          hint='The first {time} is replaced with the service start time above. e.g. "Service starts at {time}"'
        >
          <input
            id="setting-no-buses-subtext"
            disabled={saving}
            value={draft.noBusesSubMessage}
            onChange={e => set("noBusesSubMessage", e.target.value)}
            placeholder="Service starts at {time}"
            className="input-rc h-11"
          />
        </Field>

        <div
          role="group"
          aria-label="Passenger preview"
          className="flex items-start gap-2 bg-brand-accent/10 border border-brand-accent/20 rounded-xl px-4 py-3"
        >
          <Info className="w-4 h-4 shrink-0 mt-0.5 text-brand-accent" aria-hidden="true" />
          <div className="min-w-0 text-sm">
            <p className="text-xs font-semibold text-brand-accent">Passengers see</p>
            <p className="mt-1 font-semibold text-ui-ink [overflow-wrap:anywhere]">{resolveNoBusesMessage(draft.noBusesMessage)}</p>
            {/* Same fallbacks as the passenger empty state in PassengerWorkspace. */}
            <p className="text-ui-muted [overflow-wrap:anywhere]">{formatNoBusesSubMessage(draft.noBusesSubMessage || "Service starts at {time}", draft.serviceStartTime || PASSENGER_BUS_START_TIME)}</p>
          </div>
        </div>
      </div>

      {/* â”€â”€ Live Announcement Banner â”€â”€ */}
      <div className="bg-ui-paper border border-ui-line rounded-2xl p-5 flex flex-col gap-5">
        <SectionHeader icon={Megaphone} title="Live Announcement Banner" subtitle="When active, a banner appears at the top of the Passenger app home screen" />

        <Field controlId="setting-announcement-text" label="Announcement Text" hint="Keep it brief — shown in a slim banner strip">
          <textarea
            id="setting-announcement-text"
            disabled={saving}
            value={draft.announcementText}
            onChange={e => set("announcementText", e.target.value)}
            placeholder="e.g. Heavy traffic near Central Park — expect delays on Route 1A"
            rows={3}
            className="input-rc py-2 resize-none"
          />
        </Field>

        <div className="flex items-center gap-3">
          <button
            onClick={() => set("announcementActive", !draft.announcementActive)}
            disabled={saving}
            className={`relative w-11 h-6 rounded-full transition-all ${draft.announcementActive ? "bg-ui-success" : "bg-ui-hover"}`}
            role="switch"
            aria-checked={draft.announcementActive}
            aria-label="Toggle announcement"
          >
            <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-ui-on-accent shadow transition-transform ${draft.announcementActive ? "translate-x-5" : "translate-x-0"}`} />
          </button>
          <div className="flex items-center gap-1.5">
            {draft.announcementActive
              ? <Eye className="w-4 h-4 text-ui-success" />
              : <EyeOff className="w-4 h-4 text-ui-quiet" />
            }
            <span className={`text-sm font-semibold ${draft.announcementActive ? "text-ui-success" : "text-ui-muted"}`}>
              {draft.announcementActive ? "Visible to passengers" : "Hidden"}
            </span>
          </div>
        </div>

        {draft.announcementActive && draft.announcementText && (
          <div className="bg-brand-accent/10 border border-brand-accent/20 rounded-xl px-4 py-3 flex items-start gap-2">
            <Megaphone className="w-4 h-4 text-brand-accent shrink-0 mt-0.5" />
            <p className="text-sm text-ui-ink font-medium leading-snug">{draft.announcementText}</p>
          </div>
        )}
      </div>

      {/* Saved separately: a different document and admin-only endpoint. */}
      <PassengerRoutesSettings />

      <AlertModal
        isOpen={Boolean(alertMessage)}
        message={alertMessage || ""}
        onClose={() => setAlertMessage(null)}
      />
    </div>
  );
}
