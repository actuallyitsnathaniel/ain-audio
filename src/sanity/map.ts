import type {DiscoEntry, PlatformLinkSet, ReleaseType} from '../daw/data/discography'
import type {Project, VimeoEmbed} from '../daw/data/projects'
import {projects as localProjects} from '../daw/data/projects'
import type {PressItem} from '../daw/data/site'
import type {WorshipPageContent} from '../daw/data/worship'
import {localWorship} from '../daw/data/worship'
import {urlFor} from './image'
import type {
  SanityAudioProject,
  SanityPress,
  SanityRelease,
  SanityTestimonial,
  SanityWorshipPage,
} from './types'

const projectIdFromSlug = (slug: string) => slug.replace(/^audio-/, '')

const RELEASE_TYPE: Record<string, ReleaseType> = {
  single: 'single',
  ep: 'ep',
  album: 'album',
  pack: 'general',
}

export function mapAudioProjects(remote: SanityAudioProject[]): Project[] {
  return remote.map((doc, index) => {
    const id = projectIdFromSlug(doc.slug)
    const local = localProjects.find((p) => p.id === id)
    const art =
      doc.image?.asset
        ? urlFor(doc.image).width(1200).height(1200).fit('crop').url()
        : local?.art ?? ''

    const vimeo: VimeoEmbed[] | undefined = doc.videos?.length
      ? doc.videos
          .filter((v): v is {url: string; aspectRatio?: string} => Boolean(v.url))
          .map((v) => ({src: v.url, ratio: v.aspectRatio || '16 / 9'}))
      : local?.vimeo

    return {
      id,
      artist: doc.title || local?.artist || id,
      subtitle: doc.subtitle || local?.subtitle || '',
      roles: doc.roles?.length ? doc.roles : local?.roles || [],
      art,
      color: local?.color ?? ['#8E7DE0', '#7D9BD1', '#5FB8A6', '#D1A05F', '#C97D7D'][index % 5],
      desc: doc.summary || local?.desc || '',
      vimeo,
    }
  })
}

export function mapDiscography(releases: SanityRelease[]): Record<string, DiscoEntry[]> {
  const out: Record<string, DiscoEntry[]> = {}
  for (const release of releases) {
    if (!release.projectSlug) continue
    const projectId = projectIdFromSlug(release.projectSlug)
    const links: PlatformLinkSet = {}
    for (const link of release.links || []) {
      if (!link.platform || !link.url) continue
      const platform = link.platform as keyof PlatformLinkSet
      links[platform] = link.url
    }
    const entry: DiscoEntry = {
      title: release.title,
      type: RELEASE_TYPE[release.releaseType] ?? 'general',
      art: release.cover?.asset
        ? urlFor(release.cover).width(800).height(800).fit('crop').url()
        : '',
      links,
      note: release.note,
    }
    ;(out[projectId] ||= []).push(entry)
  }
  return out
}

export function mapPress(items: SanityPress[]): PressItem[] {
  return items.map((item) => ({
    title: item.title,
    subtitle: item.source,
    href: item.url,
  }))
}

export function portableTextToParagraphs(
  blocks: Array<{_type?: string; children?: Array<{text?: string}>}> | undefined,
): string[] {
  if (!blocks?.length) return []
  return blocks
    .filter((b) => b._type === 'block')
    .map((b) => (b.children || []).map((c) => c.text || '').join(''))
    .filter(Boolean)
}

function imageUrl(
  image: SanityWorshipPage['ogImage'],
  width = 900,
  height?: number,
) {
  if (!image?.asset) return undefined
  let builder = urlFor(image).width(width).quality(72).auto('format')
  if (height) builder = builder.height(height).fit('crop')
  return builder.url()
}

export function mapWorshipPage(
  doc: SanityWorshipPage | null,
  testimonials: SanityTestimonial[] = [],
): WorshipPageContent {
  const base = localWorship
  if (!doc) {
    return {
      ...base,
      testimonials: testimonials.map((t) => ({
        name: t.name,
        role: t.role,
        date: t.date,
        platform: t.platform,
        quote: t.quote,
      })),
    }
  }

  const services =
    doc.services
      ?.filter((s): s is {icon: string; title: string; blurb: string; bullets?: string[]} =>
        Boolean(s.icon && s.title && s.blurb),
      )
      .map((s) => ({
        icon: s.icon,
        title: s.title,
        description: s.blurb,
        details: s.bullets?.filter(Boolean) ?? [],
      })) ?? base.services

  const steps =
    doc.steps
      ?.filter((s): s is {number: string; title: string; description: string} =>
        Boolean(s.number && s.title && s.description),
      )
      .map((s) => ({
        number: s.number,
        title: s.title,
        description: s.description,
      })) ?? base.steps

  const experience =
    doc.experience
      ?.filter(
        (
          e,
        ): e is {
          organization: string
          role: string
          start: string
          end: string
          group: 'church' | 'artist'
          location?: string
          bullets?: string[]
        } => Boolean(e.organization && e.role && e.start && e.end && e.group),
      )
      .map((e) => ({
        organization: e.organization,
        location: e.location,
        role: e.role,
        start: e.start,
        end: e.end,
        bullets: e.bullets?.filter(Boolean),
        group: e.group,
      })) ?? base.experience

  const rig =
    doc.rig
      ?.filter((r): r is {label: string; value: string} => Boolean(r.label && r.value))
      .map((r) => ({label: r.label, value: r.value})) ?? base.rig

  const recordings =
    doc.recordings
      ?.filter((r): r is {label: string; date: string; youtubeId: string; startSeconds?: number} =>
        Boolean(r.label && r.date && r.youtubeId),
      )
      .map((r) => ({
        label: r.label,
        date: r.date,
        youtubeId: r.youtubeId,
        startSeconds: r.startSeconds ?? 0,
      }))
      .slice(0, 3) ?? base.recordings

  const faq =
    doc.faq
      ?.filter((f): f is {question: string; answer: string} => Boolean(f.question && f.answer))
      .map((f) => ({q: f.question, a: f.answer})) ?? base.faq

  return {
    seo: {
      title: doc.seo?.title || base.seo.title,
      description: doc.seo?.description || base.seo.description,
      ogImageUrl: imageUrl(doc.ogImage) || base.seo.ogImageUrl,
    },
    hero: {
      eyebrow: doc.hero?.eyebrow || base.hero.eyebrow,
      headlineLines:
        doc.hero?.headlineLines?.filter(Boolean).length
          ? (doc.hero.headlineLines.filter(Boolean) as string[])
          : base.hero.headlineLines,
      subhead: doc.hero?.subhead || base.hero.subhead,
      ctaLabel: doc.hero?.ctaLabel || base.hero.ctaLabel,
      secondaryCtaLabel: doc.hero?.secondaryCtaLabel || base.hero.secondaryCtaLabel,
      imageUrl: imageUrl(doc.hero?.image, 720, 960) || base.hero.imageUrl,
      imageAlt: doc.hero?.image?.alt || base.hero.imageAlt,
    },
    services,
    servicesImageUrl:
      imageUrl(doc.servicesImage, 640, 800) || base.servicesImageUrl,
    servicesImageAlt: doc.servicesImage?.alt || base.servicesImageAlt,
    steps,
    stepsImageUrl: imageUrl(doc.stepsImage, 1200, 514) || base.stepsImageUrl,
    stepsImageAlt: doc.stepsImage?.alt || base.stepsImageAlt,
    experience,
    experienceCallout: doc.experienceCallout || base.experienceCallout,
    rig,
    recordings,
    recordingsCaption: doc.recordingsCaption || base.recordingsCaption,
    testimonials: testimonials.map((t) => ({
      name: t.name,
      role: t.role,
      date: t.date,
      platform: t.platform,
      quote: t.quote,
    })),
    faq,
    cta: {
      heading: doc.cta?.heading || base.cta.heading,
      body: doc.cta?.body || base.cta.body,
      email: doc.cta?.email || base.cta.email,
      emailSubject: doc.cta?.emailSubject || base.cta.emailSubject,
      instagram: doc.cta?.instagram || base.cta.instagram,
      resumeUrl: doc.cta?.resumeUrl || base.cta.resumeUrl,
    },
  }
}
