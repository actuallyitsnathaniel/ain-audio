import { motion } from "framer-motion";
import { fadeUp, stagger } from "../../lib/animation";

export type RigItem = {
  label: string;
  value: string;
};

export function RigSpecGrid({ items }: { items: RigItem[] }) {
  return (
    <motion.div
      className="rounded-sm border border-line bg-panel overflow-hidden"
      variants={stagger}
      role="table"
      aria-label="Live rig specifications"
    >
      <div className="border-b border-line px-4 py-2 font-mono text-[11px] tracking-[0.12em] text-faint">
        // rig.spec
      </div>
      {items.map((item, i) => (
        <motion.div
          key={item.label}
          className={`grid grid-cols-[7rem_1fr] gap-4 px-4 py-3 sm:grid-cols-[9rem_1fr] ${
            i < items.length - 1 ? "border-b border-line" : ""
          }`}
          variants={fadeUp}
          role="row"
        >
          <span
            className="font-mono text-[12px] tracking-[0.08em] text-accent"
            role="rowheader"
          >
            {item.label}
          </span>
          <span className="text-sm text-dim" role="cell">
            {item.value}
          </span>
        </motion.div>
      ))}
    </motion.div>
  );
}
