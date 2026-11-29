import { motion } from "framer-motion";
import { fadeUp } from "../../lib/animation";

export type Testimonial = {
  name: string;
  role?: string;
  date?: string;
  platform?: string;
  quote: string;
};

const Stars = () => (
  <span
    className="text-accent text-lg tracking-wider"
    aria-label="5 out of 5 stars"
  >
    ★★★★★
  </span>
);

export function TestimonialCard({ t }: { t: Testimonial }) {
  return (
    <motion.div
      className="flex flex-col gap-4 rounded-sm border border-line bg-panel p-8 text-left"
      variants={fadeUp}
    >
      <Stars />
      <p className="text-daw-text text-sm leading-relaxed italic">
        &ldquo;{t.quote}&rdquo;
      </p>
      <div className="mt-auto pt-4 border-t border-line flex justify-between items-end">
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-semibold">{t.name}</span>
          {t.role ? (
            <span className="font-mono text-xs text-faint">{t.role}</span>
          ) : null}
        </div>
        <div className="flex flex-col items-end gap-0.5">
          {t.date ? (
            <span className="font-mono text-xs text-faint">{t.date}</span>
          ) : null}
          {t.platform ? (
            <span className="font-mono text-xs text-accent">{t.platform}</span>
          ) : null}
        </div>
      </div>
    </motion.div>
  );
}
