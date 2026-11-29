import { useId, useState } from "react";

export type YoutubeRecording = {
  label: string;
  date: string;
  youtubeId: string;
  startSeconds?: number;
};

export function YoutubeFacade({
  recording,
}: {
  recording: YoutubeRecording;
}) {
  const [active, setActive] = useState(false);
  const titleId = useId();
  const start = recording.startSeconds ?? 0;
  const thumb = `https://i.ytimg.com/vi/${recording.youtubeId}/hqdefault.jpg`;
  const embed = `https://www.youtube-nocookie.com/embed/${recording.youtubeId}?autoplay=1&start=${start}&rel=0`;

  return (
    <figure className="m-0 flex flex-col gap-3">
      <div className="relative aspect-video overflow-hidden rounded-sm border border-line bg-panel">
        {active ? (
          <iframe
            title={recording.label}
            src={embed}
            className="absolute inset-0 h-full w-full"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
            loading="lazy"
          />
        ) : (
          <button
            type="button"
            className="group absolute inset-0 flex items-center justify-center
              focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
            onClick={() => setActive(true)}
            aria-describedby={titleId}
          >
            <img
              src={thumb}
              alt=""
              className="absolute inset-0 h-full w-full object-cover"
              loading="lazy"
            />
            <span className="absolute inset-0 bg-black/45 transition-colors group-hover:bg-black/35" />
            <span
              className="relative z-1 flex h-14 w-14 items-center justify-center rounded-full
                border border-accent bg-accent/90 text-[#111]
                transition-transform duration-150 group-hover:scale-105"
              aria-hidden
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
                <path d="M8 5v14l11-7z" />
              </svg>
            </span>
            <span className="sr-only">Play {recording.label}</span>
          </button>
        )}
      </div>
      <figcaption id={titleId} className="flex flex-col gap-0.5 text-left">
        <span className="text-sm font-semibold">{recording.label}</span>
        <span className="font-mono text-[11px] text-faint">{recording.date}</span>
      </figcaption>
    </figure>
  );
}
