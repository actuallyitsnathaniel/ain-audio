import { motion } from "framer-motion";
import { fadeUp, stagger } from "../../lib/animation";

export type ServiceCard = {
  title: string;
  icon: string;
  description: string;
  details: string[];
};

export function ServiceCards({ services }: { services: ServiceCard[] }) {
  return (
    <motion.div
      className="grid grid-cols-1 md:grid-cols-3 gap-6"
      variants={stagger}
    >
      {services.map((s) => (
        <motion.div
          key={s.title}
          className="flex flex-col gap-4 rounded-sm border border-line bg-panel p-8 text-left
            transition-[border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-line2"
          variants={fadeUp}
        >
          <span className="text-3xl text-accent" aria-hidden>
            {s.icon}
          </span>
          <h3 className="text-2xl font-bold">{s.title}</h3>
          <p className="text-dim text-sm leading-relaxed">{s.description}</p>
          <ul className="mt-2 flex flex-col gap-2">
            {s.details.map((d) => (
              <li
                key={d}
                className="text-sm text-faint flex items-center gap-2"
              >
                <span className="text-accent" aria-hidden>
                  —
                </span>{" "}
                {d}
              </li>
            ))}
          </ul>
        </motion.div>
      ))}
    </motion.div>
  );
}
