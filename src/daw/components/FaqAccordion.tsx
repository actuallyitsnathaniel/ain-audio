import { useState } from "react";
import { motion, useReducedMotion } from "framer-motion";

export type FaqItem = {
  q: string;
  a: string;
};

function FaqRow({ q, a }: FaqItem) {
  const [open, setOpen] = useState(false);
  const reduceMotion = useReducedMotion();

  return (
    <div className="border-b border-line">
      <button
        type="button"
        className="w-full flex justify-between items-center py-5 text-left gap-4
          hover:text-dim transition-colors duration-150
          focus:outline-none focus-visible:underline focus-visible:decoration-accent focus-visible:underline-offset-4"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <span className="text-base font-semibold">{q}</span>
        <span
          className={`text-accent text-xl leading-none transition-transform duration-200 ${
            open ? "rotate-45" : "rotate-0"
          }`}
          aria-hidden
        >
          +
        </span>
      </button>
      {open && (
        <motion.p
          className="pb-5 text-sm text-dim leading-relaxed"
          initial={reduceMotion ? false : { opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.2 }}
        >
          {a}
        </motion.p>
      )}
    </div>
  );
}

export function FaqAccordion({ items }: { items: FaqItem[] }) {
  return (
    <div>
      {items.map((item) => (
        <FaqRow key={item.q} {...item} />
      ))}
    </div>
  );
}
