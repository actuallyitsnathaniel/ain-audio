import { engine } from "../engine";
import { useTransport } from "../hooks/useTransport";
import { useLab } from "../hooks/useLab";

export function PlayButton({ size = 55 }: { size?: number }) {
  const lab = useLab();
  const tp = useTransport();
  return (
    <button
      className="flex flex-none items-center justify-center rounded-[3px] bg-accent text-[#111] transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--accent)_85%,white)]"
      style={{ width: size, height: size }}
      onClick={() => engine.toggle()}
      aria-label={tp.labPlaying ? "pause" : "play"}
    >
      {lab.loading ? (
        <span className="play-spinner" />
      ) : tp.labPlaying ? (
        <span className="icon-pause" />
      ) : (
        <span className="icon-play" />
      )}
    </button>
  );
}
