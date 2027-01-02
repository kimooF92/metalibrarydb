"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AdTranscriptViewer, type TranscriptSegment } from "@/components/ad-transcript-viewer";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { ScriptDetail } from "@/lib/script-library";
import { scriptCuration } from "@/lib/script-taxonomy";
import { selectPlayableAdVideo } from "@/lib/fb-cdn";
import { useAdVideoPlayback } from "@/lib/use-ad-video-playback";
import { requestAdMediaRefresh } from "@/lib/ad-media-refresh-client";

type Curation = Pick<ScriptDetail, "id" | "saved" | "tags" | "notes">;

export function ScriptDrawer({ id, workspaceId, onClose, onCuration }: {
  id: string; workspaceId: string; onClose: () => void; onCuration: (change: Curation) => void;
}) {
  const [script, setScript] = useState<ScriptDetail | null>(null);
  const [saved, setSaved] = useState(false);
  const [tags, setTags] = useState("");
  const [notes, setNotes] = useState("");
  const [time, setTime] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [isRefreshingVideo, setIsRefreshingVideo] = useState(false);
  const [videoFeedback, setVideoFeedback] = useState("");
  const player = useRef<HTMLVideoElement>(null);
  const endpoint = `/api/scripts/${id}`;
  const playback = useAdVideoPlayback(script?.videoUrl ?? null, script?.adId);

  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { headers: { "x-workspace-id": workspaceId }, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load this script.");
        const data: ScriptDetail = await response.json();
        if (controller.signal.aborted) return;
        setScript(data);
        setSaved(data.saved);
        setTags(data.tags.join(", "));
        setNotes(data.notes);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setFeedback(error.message);
      });
    return () => controller.abort();
  }, [endpoint, workspaceId]);

  async function save() {
    if (!script || isSaving) return;
    const patch = scriptCuration.safeParse({ saved, notes, tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean) });
    if (!patch.success) {
      setFeedback("Use up to 12 tags of 40 characters each and a note of up to 3,000 characters.");
      return;
    }
    const changes = Object.fromEntries(Object.entries(patch.data).filter(([key, value]) =>
      JSON.stringify(script[key as "saved" | "notes" | "tags"]) !== JSON.stringify(value)));
    if (!Object.keys(changes).length) return;
    setIsSaving(true);
    setFeedback("");
    try {
      const response = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "x-workspace-id": workspaceId },
        body: JSON.stringify(changes),
      });
      if (!response.ok) throw new Error("Could not save changes.");
      const result: Curation = await response.json();
      setScript((current) => current && { ...current, ...result });
      setSaved(result.saved);
      setTags(result.tags.join(", "));
      setNotes(result.notes);
      onCuration(result);
      setFeedback("Changes saved.");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Could not save changes.");
    } finally {
      setIsSaving(false);
    }
  }

  async function copy() {
    const spoken = script?.transcript.fullText;
    if (!spoken) return;
    try {
      await navigator.clipboard.writeText(spoken);
      setFeedback("Script copied.");
    } catch {
      setFeedback("Could not copy the script.");
    }
  }

  async function refreshVideo() {
    if (!script || isRefreshingVideo) return;
    setIsRefreshingVideo(true);
    setVideoFeedback("");
    try {
      const result = await requestAdMediaRefresh(script.adId, { force: playback.failed });
      const videoUrl = selectPlayableAdVideo([
        ...(result.refreshedVideoUrl ? [result.refreshedVideoUrl] : []),
        ...(result.ad?.mediaUrls ?? []),
      ]);
      if (!result.success || !videoUrl) {
        setVideoFeedback("A playable video could not be recovered.");
        return;
      }
      setScript((current) => current && {
        ...current, videoUrl, thumbnailUrl: result.ad?.thumbnailUrl ?? current.thumbnailUrl,
      });
      setTime(0);
      playback.retry();
    } catch {
      setVideoFeedback("Could not refresh the video. Try again.");
    } finally {
      setIsRefreshingVideo(false);
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent
      containerClassName="items-stretch justify-end p-0 sm:p-0 md:p-0"
      className="h-full max-w-3xl overflow-y-auto rounded-none bg-background"
    >
      <DialogTitle className="pr-10 text-xl font-semibold">{script?.brand || "Script details"}</DialogTitle>
      {feedback && <p role="status" className="my-3 text-sm text-slate-600 dark:text-slate-300">{feedback}</p>}
      {!script && !feedback && <p className="mt-4 text-sm">Loading script…</p>}
      {script && <div className="mt-4 space-y-5">
        {playback.src
          ? <video key={playback.src} ref={player} src={playback.src} poster={script.thumbnailUrl ?? undefined}
              controls playsInline preload="none" autoPlay={false} onError={playback.onError}
              className="max-h-80 w-full rounded-xl bg-black"
              onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)} />
          : <div className="flex flex-wrap items-center gap-3 text-sm">
            <Button type="button" variant="outline" onClick={refreshVideo} disabled={isRefreshingVideo}>
              {isRefreshingVideo ? "Refreshing video…" : "Refresh video"}
            </Button>
            {/^\d+$/.test(script.adArchiveId) && <a className={buttonVariants({ variant: "link" })}
              href={`https://www.facebook.com/ads/library/?id=${script.adArchiveId}`}
              target="_blank" rel="noopener noreferrer">Watch on Meta Ad Library</a>}
            {videoFeedback && <p role="status">{videoFeedback}</p>}
          </div>}
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={copy} disabled={!script.transcript.fullText}>Copy Script</Button>
          {script.productId && <Link href={`/products?productId=${encodeURIComponent(script.productId)}`}
            className={buttonVariants({ variant: "outline" })} target="_blank" rel="noopener noreferrer"
            prefetch={false}>View product</Link>}
          {script.productUrl && <a href={script.productUrl} target="_blank" rel="noopener noreferrer"
            className={buttonVariants({ variant: script.productId ? "link" : "outline" })}>
            {script.productId ? "Store page" : "View product"}
          </a>}
          {script.transcript.isTruncated && <span className="text-sm text-amber-700 dark:text-amber-300">Transcript truncated</span>}
        </div>
        {script.transcript.status === "completed" && <div className="rounded-xl bg-slate-950 p-3 text-slate-100">
          <AdTranscriptViewer
            adId={script.adId}
            variant="full-tab"
            currentTime={time}
            onSeek={playback.src ? (seconds) => {
              if (player.current) player.current.currentTime = seconds;
              setTime(seconds);
            } : undefined}
            transcript={{
              status: "completed",
              language: script.transcript.language ?? undefined,
              fullText: script.transcript.fullText ?? undefined,
              hookText: script.transcript.hookText,
              durationSeconds: script.transcript.durationSeconds ?? undefined,
              isTruncated: script.transcript.isTruncated === true,
              segments: (script.transcript.segments as TranscriptSegment[] | null) ?? [],
            }}
          />
        </div>}
        <form className="space-y-3 border-t pt-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <h3 className="font-semibold">Workspace curation</h3>
          <label className="flex items-center gap-2 text-sm" htmlFor="script-drawer-saved">
            <Switch id="script-drawer-saved" checked={saved} onCheckedChange={setSaved} /> Saved
          </label>
          <label className="block text-sm">Tags <span className="text-muted-foreground">(comma-separated)</span>
            <Input className="mt-1" value={tags} onChange={(event) => setTags(event.target.value)} />
          </label>
          <label className="block text-sm">Notes
            <Textarea className="mt-1" rows={3} maxLength={3000} value={notes} onChange={(event) => setNotes(event.target.value)} />
          </label>
          <Button type="submit" disabled={isSaving}>{isSaving ? "Saving…" : "Save changes"}</Button>
        </form>
      </div>}
    </DialogContent>
  </Dialog>;
}
