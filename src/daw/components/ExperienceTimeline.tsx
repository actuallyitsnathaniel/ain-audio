import { motion } from "framer-motion";
import { fadeUp, stagger } from "../../lib/animation";

export type ExperienceEntry = {
  organization: string;
  location?: string;
  role: string;
  start: string;
  end: string;
  bullets?: string[];
  group: "church" | "artist";
};

function TimelineGroup({
  label,
  entries,
}: {
  label: string;
  entries: ExperienceEntry[];
}) {
  if (entries.length === 0) return null;

  return (
    <motion.div className="flex flex-col gap-4" variants={stagger}>
      <motion.p
        className="font-mono text-[11px] tracking-[0.12em] text-accent"
        variants={fadeUp}
      >
        {label}
      </motion.p>
      <ol className="relative m-0 flex list-none flex-col gap-0 border-l border-line pl-0">
        {entries.map((e) => (
          <motion.li
            key={`${e.organization}-${e.start}`}
            className="relative ml-4 border-b border-line py-5 last:border-b-0"
            variants={fadeUp}
          >
            <span
              className="absolute top-7 -left-[1.35rem] h-2 w-2 rounded-[1px] bg-accent"
              aria-hidden
            />
            <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
              <h3 className="m-0 text-lg font-bold">{e.organization}</h3>
              <span className="font-mono text-[11px] tracking-[0.06em] text-faint whitespace-nowrap">
                {e.start} – {e.end}
              </span>
            </div>
            <p className="m-0 mt-1 text-sm text-dim">
              {e.role}
              {e.location ? (
                <span className="text-faint"> · {e.location}</span>
              ) : null}
            </p>
            {e.bullets && e.bullets.length > 0 ? (
              <ul className="mt-2 flex flex-col gap-1">
                {e.bullets.map((b) => (
                  <li
                    key={b}
                    className="text-sm text-faint flex items-start gap-2"
                  >
                    <span className="text-accent mt-0.5" aria-hidden>
                      —
                    </span>
                    {b}
                  </li>
                ))}
              </ul>
            ) : null}
          </motion.li>
        ))}
      </ol>
    </motion.div>
  );
}

export function ExperienceTimeline({
  entries,
  callout,
}: {
  entries: ExperienceEntry[];
  callout?: string;
}) {
  const churches = entries.filter((e) => e.group === "church");
  const artists = entries.filter((e) => e.group === "artist");

  return (
    <motion.div className="flex flex-col gap-10" variants={stagger}>
      <TimelineGroup label="// churches" entries={churches} />
      <motion.div className="flex flex-col gap-4" variants={stagger}>
        <TimelineGroup label="// artists" entries={artists} />
        {callout ? (
          <motion.p
            className="font-mono text-[12px] leading-relaxed text-dim border border-line bg-panel px-4 py-3 rounded-sm"
            variants={fadeUp}
          >
            {callout}
          </motion.p>
        ) : null}
      </motion.div>
    </motion.div>
  );
}
