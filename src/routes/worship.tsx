import { useEffect, useRef, useState } from "react";
import {
  motion,
  useReducedMotion,
  useScroll,
  useTransform,
} from "framer-motion";

import { DawShell } from "../daw/DawShell";
import { TrackSection } from "../daw/components/TrackSection";
import { SectionHead } from "../daw/components/SectionHead";
import { FaqAccordion } from "../daw/components/FaqAccordion";
import { TestimonialCard } from "../daw/components/TestimonialCard";
import { YoutubeFacade } from "../daw/components/YoutubeFacade";
import { ctaAccent, ctaBtn, ctaTextLink } from "../daw/components/cta-styles";
import { localWorship, type WorshipPageContent } from "../daw/data/worship";
import { scrollToId } from "../daw/lab-utils";
import SEO from "../components/seo";
import { fadeUp, stagger } from "../lib/animation";
import { fetchWorshipPage } from "../sanity/fetch";
import heroFallback from "../assets/images/event-photos/ryland-21.jpg";

function mailto(email: string, subject?: string) {
  const q = subject ? `?subject=${encodeURIComponent(subject)}` : "";
  return `mailto:${email}${q}`;
}

/** Thin mono label used instead of the events-style framed cards. */
function MonoLabel({ children }: { children: string }) {
  return (
    <span className="font-mono text-[11px] tracking-[0.14em] text-accent">
      {children}
    </span>
  );
}

// ─── Hero: type stack + full-bleed photo band (not side-by-side card) ────────

const Hero = ({ content }: { content: WorshipPageContent }) => {
  const { hero } = content;
  const img = hero.imageUrl || heroFallback;
  const reduceMotion = useReducedMotion();
  const bandRef = useRef<HTMLDivElement>(null);
  const { scrollYProgress } = useScroll({
    target: bandRef,
    offset: ["start end", "end start"],
  });
  const imgY = useTransform(
    scrollYProgress,
    [0, 1],
    reduceMotion ? [0, 0] : ["-6%", "6%"],
  );

  return (
    <TrackSection
      id="hero"
      label="hero"
      rail="00"
      fill={false}
      className="pt-30 pb-12 max-[760px]:pt-20 max-[760px]:pb-8"
    >
      <motion.div
        className="grid w-full grid-cols-1 items-center gap-10 md:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] md:gap-12"
        initial="hidden"
        animate="visible"
        variants={stagger}
      >
        <div className="flex flex-col gap-6">
          <motion.div variants={fadeUp}>
            <MonoLabel>{hero.eyebrow}</MonoLabel>
          </motion.div>
          <motion.h1
            className="m-0 text-[clamp(2.75rem,7vw,4.75rem)] font-extrabold leading-[0.92] tracking-[-0.04em]"
            variants={fadeUp}
          >
            {hero.headlineLines.map((line, i) => {
              const last = i === hero.headlineLines.length - 1;
              return (
                <span key={line} className="block">
                  {line}
                  {last ? (
                    <span className="cursor-blink font-normal text-accent">
                      _
                    </span>
                  ) : null}
                </span>
              );
            })}
          </motion.h1>
          <motion.p
            className="m-0 max-w-xl text-base leading-relaxed text-dim md:text-lg"
            variants={fadeUp}
          >
            {hero.subhead}
          </motion.p>
          <motion.div
            className="flex flex-wrap items-center gap-5 pt-2"
            variants={fadeUp}
          >
            <button
              type="button"
              className={ctaAccent}
              onClick={() => scrollToId("contact")}
            >
              {hero.ctaLabel}
            </button>
            <button
              type="button"
              className={ctaTextLink}
              onClick={() => scrollToId("listen")}
            >
              {hero.secondaryCtaLabel} →
            </button>
          </motion.div>
        </div>

        <motion.div
          ref={bandRef}
          className="relative aspect-[3/4] w-full max-h-[min(70vh,36rem)] overflow-hidden border border-line md:max-h-[32rem]"
          variants={fadeUp}
        >
          <motion.img
            src={img}
            alt={hero.imageAlt}
            className="absolute inset-0 h-[115%] w-full object-cover object-bottom"
            style={{ y: imgY }}
          />
          <div
            className="pointer-events-none absolute inset-0 bg-linear-to-t from-daw-bg/40 via-transparent to-transparent"
            aria-hidden
          />
        </motion.div>
      </motion.div>
    </TrackSection>
  );
};

// ─── Shared 4-tile band (image + 3 items), image start or end ────────────────

type BandItem = {
  key: string;
  number: string;
  title: string;
  description: string;
  icon?: string;
  details?: string[];
};

function ImageBand({
  num,
  title,
  items,
  imageUrl,
  imageAlt,
  imageAt,
}: {
  num: string;
  title: string;
  items: BandItem[];
  imageUrl?: string;
  imageAlt: string;
  /** Desktop: image first (left) or last (right). Mobile stack follows the same order. */
  imageAt: "start" | "end";
}) {
  // Plain div — do not wrap the photo in fadeUp; staggered opacity can stick at 0.
  const imageTile = imageUrl ? (
    <div
      key="band-image"
      className="relative min-h-64 overflow-hidden bg-panel md:min-h-full"
    >
      <img
        src={imageUrl}
        alt={imageAlt}
        className="absolute inset-0 size-full object-cover object-center grayscale-20"
      />
    </div>
  ) : null;

  const itemTiles = items.map((item) => (
    <motion.article
      key={item.key}
      className="flex flex-col gap-4 bg-panel p-6 xl:p-7"
      variants={fadeUp}
    >
      <span className="font-mono text-[11px] tracking-[0.14em] text-faint">
        {item.number}
      </span>
      <h3 className="m-0 flex items-baseline gap-2 text-xl font-bold tracking-[-0.02em]">
        {item.icon ? (
          <span className="font-normal text-accent" aria-hidden>
            {item.icon}
          </span>
        ) : null}
        {item.title}
      </h3>
      <p className="m-0 text-sm leading-relaxed text-dim">{item.description}</p>
      {item.details && item.details.length > 0 ? (
        <ul className="mt-auto m-0 flex flex-col gap-1.5 p-0 pt-2">
          {item.details.map((d) => (
            <li
              key={d}
              className="flex list-none items-start gap-2 font-mono text-[11px] leading-snug tracking-[0.04em] text-faint"
            >
              <span className="mt-px text-accent" aria-hidden>
                —
              </span>
              <span>{d}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </motion.article>
  ));

  const tiles =
    imageAt === "end"
      ? [...itemTiles, imageTile]
      : [imageTile, ...itemTiles];

  return (
    <motion.div
      initial="hidden"
      whileInView="visible"
      viewport={{ once: true, margin: "-60px" }}
      variants={stagger}
      className="flex flex-col"
    >
      <motion.div variants={fadeUp}>
        <SectionHead num={num} title={title} />
      </motion.div>
      <motion.div
        className={
          "grid grid-cols-1 gap-px overflow-hidden rounded-sm border border-line bg-line " +
          (imageUrl ? "md:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-3")
        }
        variants={stagger}
      >
        {tiles}
      </motion.div>
    </motion.div>
  );
}

const Services = ({ content }: { content: WorshipPageContent }) => (
  <TrackSection id="services" label="services" rail="01" fill={false}>
    <ImageBand
      num="01"
      title="what i do"
      imageAt="start"
      imageUrl={content.servicesImageUrl}
      imageAlt={content.servicesImageAlt}
      items={content.services.map((s, i) => ({
        key: s.title,
        number: String(i + 1).padStart(2, "0"),
        title: s.title,
        description: s.description,
        icon: s.icon,
        details: s.details,
      }))}
    />
  </TrackSection>
);

const HowItWorks = ({ content }: { content: WorshipPageContent }) => (
  <TrackSection id="how-it-works" label="how it works" rail="02" fill={false}>
    <ImageBand
      num="02"
      title="how it works"
      imageAt="end"
      imageUrl={content.stepsImageUrl}
      imageAlt={content.stepsImageAlt}
      items={content.steps.map((step) => ({
        key: step.number,
        number: step.number,
        title: step.title,
        description: step.description,
      }))}
    />
  </TrackSection>
);

// ─── Experience: split churches | artists ────────────────────────────────────

const Experience = ({ content }: { content: WorshipPageContent }) => {
  const churches = content.experience.filter((e) => e.group === "church");
  const artists = content.experience.filter((e) => e.group === "artist");

  return (
    <TrackSection id="experience" label="experience" rail="03" fill={false}>
      <motion.div
        initial="hidden"
        whileInView="visible"
        viewport={{ once: true, margin: "-60px" }}
        variants={stagger}
        className="flex flex-col gap-10"
      >
        <motion.div variants={fadeUp}>
          <SectionHead num="03" title="experience" />
        </motion.div>

        <div className="grid grid-cols-1 gap-12 lg:grid-cols-2 lg:gap-16">
          <ExperienceColumn label="// churches" entries={churches} />
          <div className="flex flex-col gap-6">
            <ExperienceColumn label="// artists" entries={artists} />
            {content.experienceCallout ? (
              <motion.p
                className="m-0 border-l-2 border-accent pl-4 font-mono text-[12px] leading-relaxed text-dim"
                variants={fadeUp}
              >
                {content.experienceCallout}
              </motion.p>
            ) : null}
          </div>
        </div>
      </motion.div>
    </TrackSection>
  );
};

function ExperienceColumn({
  label,
  entries,
}: {
  label: string;
  entries: WorshipPageContent["experience"];
}) {
  return (
    <motion.div className="flex flex-col gap-5" variants={stagger}>
      <motion.p className="m-0" variants={fadeUp}>
        <MonoLabel>{label}</MonoLabel>
      </motion.p>
      <ol className="m-0 flex list-none flex-col gap-0 p-0">
        {entries.map((e) => (
          <motion.li
            key={`${e.organization}-${e.start}`}
            className="border-b border-line py-5 first:pt-0"
            variants={fadeUp}
          >
            <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
              <h3 className="m-0 text-base font-bold md:text-lg">
                {e.organization}
              </h3>
              <span className="shrink-0 font-mono text-[11px] tracking-[0.06em] text-faint">
                {e.start} – {e.end}
              </span>
            </div>
            <p className="m-0 mt-1 text-sm text-dim">
              {e.role}
              {e.location ? (
                <span className="text-faint"> · {e.location}</span>
              ) : null}
            </p>
          </motion.li>
        ))}
      </ol>
    </motion.div>
  );
}

// ─── Rig: 2×2 terminal tiles ─────────────────────────────────────────────────

const Rig = ({ content }: { content: WorshipPageContent }) => (
  <TrackSection id="rig" label="rig" rail="04" fill={false}>
    <motion.div
      initial="hidden"
      whileInView="visible"
      viewport={{ once: true, margin: "-60px" }}
      variants={stagger}
      className="flex flex-col gap-8"
    >
      <motion.div variants={fadeUp}>
        <SectionHead num="04" title="rig" />
      </motion.div>
      <motion.div
        className="grid grid-cols-1 gap-px overflow-hidden rounded-sm border border-line bg-line sm:grid-cols-2"
        variants={stagger}
        role="list"
        aria-label="Live rig specifications"
      >
        {content.rig.map((item) => (
          <motion.div
            key={item.label}
            className="flex flex-col gap-2 bg-panel px-5 py-6"
            variants={fadeUp}
            role="listitem"
          >
            <span className="font-mono text-[11px] tracking-[0.14em] text-accent">
              {item.label}
            </span>
            <span className="text-sm leading-relaxed text-dim">
              {item.value}
            </span>
          </motion.div>
        ))}
      </motion.div>
    </motion.div>
  </TrackSection>
);

// ─── Listen: featured + stack ────────────────────────────────────────────────

const Listen = ({ content }: { content: WorshipPageContent }) => {
  const [featured, ...rest] = content.recordings;

  return (
    <TrackSection id="listen" label="listen" rail="05" fill={false}>
      <motion.div
        initial="hidden"
        whileInView="visible"
        viewport={{ once: true, margin: "-60px" }}
        variants={stagger}
        className="flex flex-col gap-8"
      >
        <motion.div
          className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"
          variants={fadeUp}
        >
          <SectionHead num="05" title="listen" />
          <p className="m-0 max-w-sm font-mono text-[11px] leading-relaxed text-faint sm:pb-1 sm:text-right">
            {content.recordingsCaption}
          </p>
        </motion.div>

        {featured ? (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.4fr_1fr] lg:gap-8">
            <motion.div variants={fadeUp}>
              <YoutubeFacade recording={featured} />
            </motion.div>
            <motion.div className="flex flex-col gap-6" variants={stagger}>
              {rest.map((r) => (
                <motion.div key={`${r.youtubeId}-${r.date}`} variants={fadeUp}>
                  <YoutubeFacade recording={r} />
                </motion.div>
              ))}
            </motion.div>
          </div>
        ) : null}
      </motion.div>
    </TrackSection>
  );
};

// ─── Testimonials (hidden when empty) ────────────────────────────────────────

const Testimonials = ({
  content,
  rail,
}: {
  content: WorshipPageContent;
  rail: string;
}) => {
  if (content.testimonials.length === 0) return null;

  return (
    <TrackSection id="reviews" label="reviews" rail={rail} fill={false}>
      <motion.div
        initial="hidden"
        whileInView="visible"
        viewport={{ once: true, margin: "-60px" }}
        variants={stagger}
        className="flex flex-col gap-8"
      >
        <motion.div variants={fadeUp}>
          <SectionHead num={rail} title="what worship directors say" />
        </motion.div>
        <div className="flex flex-col gap-6">
          {content.testimonials.map((t) => (
            <TestimonialCard key={`${t.name}-${t.date ?? ""}`} t={t} />
          ))}
        </div>
      </motion.div>
    </TrackSection>
  );
};

// ─── FAQ: title left, accordion right ────────────────────────────────────────

const FAQ = ({
  content,
  rail,
}: {
  content: WorshipPageContent;
  rail: string;
}) => (
  <TrackSection id="faq" label="faq" rail={rail} fill={false}>
    <motion.div
      initial="hidden"
      whileInView="visible"
      viewport={{ once: true, margin: "-60px" }}
      variants={stagger}
      className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,16rem)_1fr] lg:gap-16"
    >
      <motion.div
        variants={fadeUp}
        className="lg:sticky lg:top-20 lg:self-start"
      >
        <SectionHead num={rail} title="faq" />
        <p className="mt-3 m-0 max-w-[28ch] text-sm text-dim">
          practical questions churches usually ask before a sunday.
        </p>
      </motion.div>
      <motion.div variants={fadeUp}>
        <FaqAccordion items={content.faq} />
      </motion.div>
    </motion.div>
  </TrackSection>
);

// ─── CTA: split band ─────────────────────────────────────────────────────────

const ContactCTA = ({
  content,
  rail,
}: {
  content: WorshipPageContent;
  rail: string;
}) => {
  const { cta } = content;
  return (
    <TrackSection id="contact" label="contact" rail={rail} fill={false}>
      <motion.div
        initial="hidden"
        whileInView="visible"
        viewport={{ once: true, margin: "-60px" }}
        variants={stagger}
        className="border-y border-line py-14 md:py-20"
      >
        <div className="grid grid-cols-1 items-end gap-10 md:grid-cols-[1.2fr_1fr] md:gap-12">
          <div className="flex flex-col gap-4">
            <motion.p variants={fadeUp}>
              <MonoLabel>{`// ${rail} contact`}</MonoLabel>
            </motion.p>
            <motion.h2
              className="m-0 text-[clamp(2rem,5vw,3.25rem)] font-extrabold tracking-[-0.03em] leading-[1.05]"
              variants={fadeUp}
            >
              {cta.heading}
            </motion.h2>
            <motion.p
              className="m-0 max-w-md text-base leading-relaxed text-dim"
              variants={fadeUp}
            >
              {cta.body}
            </motion.p>
          </div>
          <motion.div
            className="flex flex-col items-start gap-3 md:items-end"
            variants={fadeUp}
          >
            <div className="flex flex-wrap gap-3 md:justify-end">
              <a
                href={mailto(cta.email, cta.emailSubject)}
                className={ctaAccent}
              >
                email
              </a>
              {cta.instagram ? (
                <a
                  href={cta.instagram}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={ctaBtn}
                >
                  instagram
                </a>
              ) : null}
              {cta.resumeUrl ? (
                <a
                  href={cta.resumeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={ctaBtn}
                  download
                >
                  download resume
                </a>
              ) : null}
            </div>
            <p className="m-0 font-mono text-[11px] text-faint md:text-right">
              © {new Date().getFullYear()} nathaniel bowman ·
              audio.actuallyitsnathaniel.com/worship
            </p>
          </motion.div>
        </div>
      </motion.div>
    </TrackSection>
  );
};

// ─── Page ────────────────────────────────────────────────────────────────────

const Worship = () => {
  const [content, setContent] = useState<WorshipPageContent>(localWorship);
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    let cancelled = false;
    fetchWorshipPage()
      .then((data) => {
        if (!cancelled) setContent(data);
      })
      .catch((err: unknown) => {
        console.error(
          "[worship] Sanity fetch failed; using local defaults",
          err,
        );
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!reduceMotion) return;
    document.documentElement.classList.add("reduce-motion");
    return () => document.documentElement.classList.remove("reduce-motion");
  }, [reduceMotion]);

  const hasTestimonials = content.testimonials.length > 0;
  const testimonialRail = "06";
  const faqRail = hasTestimonials ? "07" : "06";
  const ctaRail = hasTestimonials ? "08" : "07";

  return (
    <DawShell>
      <SEO
        title={content.seo.title}
        description={content.seo.description}
        url="https://audio.actuallyitsnathaniel.com/worship"
        image={content.seo.ogImageUrl}
        jsonLd={{
          "@context": "https://schema.org",
          "@type": "Person",
          name: "Nathaniel Bowman",
          jobTitle: "Worship Leader & Musician",
          description: content.seo.description,
          url: "https://audio.actuallyitsnathaniel.com/worship",
          email: content.cta.email,
          areaServed: {
            "@type": "City",
            name: "Los Angeles",
          },
          sameAs: content.cta.instagram ? [content.cta.instagram] : [],
        }}
      />
      <main className="relative z-1">
        <Hero content={content} />
        <Services content={content} />
        <HowItWorks content={content} />
        <Experience content={content} />
        <Rig content={content} />
        <Listen content={content} />
        <Testimonials content={content} rail={testimonialRail} />
        <FAQ content={content} rail={faqRail} />
        <ContactCTA content={content} rail={ctaRail} />
      </main>
    </DawShell>
  );
};

export default Worship;
