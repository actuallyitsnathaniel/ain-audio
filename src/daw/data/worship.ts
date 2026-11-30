import type { ExperienceEntry } from "../components/ExperienceTimeline";
import type { FaqItem } from "../components/FaqAccordion";
import type { RigItem } from "../components/RigSpecGrid";
import type { ServiceCard } from "../components/ServiceCards";
import type { Testimonial } from "../components/TestimonialCard";
import type { YoutubeRecording } from "../components/YoutubeFacade";

export type WorshipPageContent = {
  seo: {
    title: string;
    description: string;
    ogImageUrl?: string;
  };
  hero: {
    eyebrow: string;
    headlineLines: string[];
    subhead: string;
    ctaLabel: string;
    secondaryCtaLabel: string;
    imageUrl?: string;
    imageAlt: string;
  };
  services: ServiceCard[];
  servicesImageUrl?: string;
  servicesImageAlt: string;
  steps: Array<{ number: string; title: string; description: string }>;
  stepsImageUrl?: string;
  stepsImageAlt: string;
  experience: ExperienceEntry[];
  experienceCallout?: string;
  rig: RigItem[];
  recordings: YoutubeRecording[];
  recordingsCaption: string;
  testimonials: Testimonial[];
  faq: FaqItem[];
  cta: {
    heading: string;
    body: string;
    email: string;
    emailSubject?: string;
    instagram?: string;
    resumeUrl?: string;
  };
};

export const localWorship: WorshipPageContent = {
  seo: {
    title: "Worship Leader & Musician — Los Angeles | actuallyitsnathaniel",
    description:
      "worship leader, vocalist, guitarist, and tracks player serving churches across los angeles since 2016. lead, support, or run sunday tracks.",
  },
  hero: {
    eyebrow: "worship leader · vocalist · guitarist · tracks & synths",
    // alternatives:
    // every sunday, / fully prepared._
    // from the front / or from the back._
    headlineLines: ["lead the room,", "serve the song."],
    subhead:
      "worship leader and multi-instrumentalist serving churches across los angeles since 2016. i lead from vocals and acoustic guitar, support on electric, keys, and harmonies, and bring my own tracks rig.",
    ctaLabel: "bring nathaniel on",
    secondaryCtaLabel: "listen first",
    imageAlt: "Nathaniel Bowman leading worship",
  },
  services: [
    {
      title: "leading worship",
      icon: "†",
      description:
        "building sets around the sermon, setting keys and arrangements, leading the band from acoustic or electric, with or without tracks.",
      details: [
        "set planning & keys",
        "rehearsal leadership",
        "communion & response moments",
        "tracks-free or full production",
      ],
    },
    {
      title: "band support",
      icon: "♪",
      description: "the musician a worship leader can hand anything to.",
      details: [
        "electric guitar (lead or ambient)",
        "synths & keys",
        "harmony & background vocals",
        "fill-ins on short notice",
      ],
    },
    {
      title: "tracks & production",
      icon: "◈",
      description: "live rigs that just work on sunday.",
      details: [
        "ableton live & mainstage sets",
        "click, cues & backing tracks",
        "midi control of analog synths",
        "front-of-house & stream audio",
      ],
    },
  ],
  steps: [
    {
      number: "01",
      title: "reach out",
      description:
        "share your service times, style, and what seat you need filled.",
    },
    {
      number: "02",
      title: "prep together",
      description:
        "set list, keys, references, and (if you use them) tracks are dialed in before rehearsal.",
    },
    {
      number: "03",
      title: "show up ready",
      description:
        "arrives early with my own rig and in-ears, line-checks fast, and serves the room.",
    },
  ],
  servicesImageAlt: "Nathaniel Bowman playing electric guitar",
  stepsImageAlt: "Nathaniel Bowman in a worship setting",
  experience: [
    {
      organization: "A Home in LA (Glendale Church)",
      location: "Glendale, CA",
      role: "Worship Team, Electric Guitar & Vocals",
      start: "Jul 2026",
      end: "present",
      bullets: ["electric guitar & vocals on the worship team"],
      group: "church",
    },
    {
      organization: "San Marino Community Church",
      location: "San Marino, CA",
      role: "Worship Leader & Worship/Production Team",
      start: "Jun 2025",
      end: "Jun 2026",
      bullets: ["led worship and supported production"],
      group: "church",
    },
    {
      organization: "Renewal SGV",
      location: "San Gabriel Valley, CA",
      role: "Worship Team, Vocals",
      start: "Feb 2025",
      end: "May 2025",
      bullets: ["vocals on the worship team"],
      group: "church",
    },
    {
      organization: "Foothills Community Church",
      location: "Pasadena, CA",
      role: "Worship Leader",
      start: "Aug 2024",
      end: "Dec 2024",
      bullets: ["led sunday worship"],
      group: "church",
    },
    {
      organization: "Joint Base Lewis-McChord Chapel",
      location: "JBLM, WA",
      role: "Praise Team Rotating Leader",
      start: "Oct 2021",
      end: "Feb 2022",
      bullets: ["rotating praise team leadership"],
      group: "church",
    },
    {
      organization: "Grace Church of Glendora",
      location: "Glendora, CA",
      role: "Audio Engineer & Stream Team",
      start: "2020",
      end: "2021",
      bullets: ["live audio and stream support"],
      group: "church",
    },
    {
      organization: "House churches & ministry events",
      location: "Southern California",
      role: "Acoustic Guitar & Harmony Vocals",
      start: "2016",
      end: "2017",
      bullets: ["acoustic guitar and harmony vocals"],
      group: "church",
    },
    {
      organization: "Ryland",
      location: "Los Angeles, CA",
      role: "Tracks, synths, harmony & background vocals",
      start: "2018",
      end: "present",
      bullets: ["tracks, synths, and background vocals"],
      group: "artist",
    },
    {
      organization: "John White",
      location: "Los Angeles, CA",
      role: "Tracks, synths, harmony & background vocals; FOH engineer",
      start: "2020",
      end: "present",
      bullets: ["tracks, synths, vocals, and front-of-house"],
      group: "artist",
    },
    {
      organization: "Sam Denton",
      location: "Los Angeles, CA",
      role: "Tracks, synths, harmony & background vocals",
      start: "2016",
      end: "present",
      bullets: ["tracks, synths, and background vocals"],
      group: "artist",
    },
  ],
  experienceCallout:
    "played all three artists' sets in one night at adults only, los angeles (2024).",
  rig: [
    { label: "tracks", value: "macbook running ableton live" },
    { label: "keys", value: "sequential prophet-6, roland juno-ds61" },
    {
      label: "guitars",
      value: "electric + pedalboard (lead & ambient), acoustic",
    },
    { label: "monitoring", value: "personal in-ear monitors" },
  ],
  recordings: [
    {
      label: "Leading (acoustic)",
      date: "Oct 5, 2025",
      youtubeId: "g1l9-_UqM1I",
      startSeconds: 48,
    },
    {
      label: "Leading (acoustic)",
      date: "Jul 6, 2025",
      youtubeId: "HEp48mMmmJA",
      startSeconds: 0,
    },
    {
      label: "Playing (acoustic)",
      date: "Apr 12, 2026",
      youtubeId: "mqJiPOFnupg",
      startSeconds: 553,
    },
  ],
  recordingsCaption:
    "full-service livestreams; each one starts at the worship set.",
  testimonials: [],
  faq: [
    {
      q: "do you lead, play, or both?",
      a: "both. i can lead from the front (vocals + acoustic or electric) or sit in as a band member on guitar, keys/synths, or harmony vocals — whatever seat you need filled.",
    },
    {
      q: "do you bring your own gear?",
      a: "yes. i bring my own guitars, pedalboard, keys/synths as needed, laptop tracks rig, and personal in-ears. happy to work with house keys or DI setups when that serves the room better.",
    },
    {
      q: "can you build and run tracks for our team?",
      a: "yes. i build and run ableton live / mainstage sets with click, cues, and backing tracks, including midi control of analog synths when the arrangement calls for it.",
    },
    {
      q: "do you play with click and in-ears?",
      a: "yes — comfortable with click, cues, and in-ears, and i bring my own monitoring. also fine without tracks when the service is organically led.",
    },
    {
      q: "what's your availability for rehearsals and sundays?",
      a: "typically available for midweek rehearsals and sunday mornings in the greater los angeles area. share your schedule and i'll confirm quickly.",
    },
    {
      q: "do you serve outside los angeles?",
      a: "yes, with advance notice — open to churches beyond LA when travel works for both of us.",
    },
    {
      q: "are you comfortable with a statement of faith or background check?",
      a: "yes. happy to review your statement of faith and complete any background check your church requires.",
    },
  ],
  cta: {
    heading: "ready for sunday?",
    body: "tell me about your church, your service times, and the seat you need filled, and i'll get back to you within 24 hours.",
    email: "nathanielrbowman@gmail.com",
    emailSubject: "Worship booking inquiry",
    instagram: "https://instagram.com/actuallyitsnathaniel",
  },
};
