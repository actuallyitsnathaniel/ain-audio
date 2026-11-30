import type {PortableTextBlock} from '@portabletext/types'

export type SanityImage = {
  _type?: 'image'
  asset?: {_ref?: string; _type?: 'reference'}
  alt?: string
}

export type SanityHireOffer = {
  headline?: string
  lead?: string
  produceMix?: string
  mixOnly?: string
  mastering?: string
  scope?: string
  payment?: string
  mailto?: string
  primaryCta?: string
  soundBetterCta?: string
}

export type SanitySite = {
  name?: string
  headline?: string
  description?: string
  about?: PortableTextBlock[]
  links?: Array<{label?: string; url?: string}>
  hire?: SanityHireOffer
  seo?: {title?: string; description?: string}
}

export type SanityAudioProject = {
  _id: string
  title: string
  slug: string
  subtitle?: string
  roles?: string[]
  summary?: string
  image?: SanityImage
  videos?: Array<{url?: string; aspectRatio?: string}>
}

export type SanityRelease = {
  _id: string
  title: string
  slug: string
  releaseType: 'single' | 'ep' | 'album' | 'pack'
  note?: string
  cover?: SanityImage
  links?: Array<{platform?: string; url?: string}>
  projectSlug?: string
}

export type SanityPress = {
  title: string
  source: string
  url: string
}

export type SanityPage = {
  title?: string
  summary?: string
  body?: PortableTextBlock[]
  seo?: {title?: string; description?: string}
}

export type SanityWorshipPage = {
  seo?: {title?: string; description?: string}
  ogImage?: SanityImage
  hero?: {
    eyebrow?: string
    headlineLines?: string[]
    subhead?: string
    ctaLabel?: string
    secondaryCtaLabel?: string
    image?: SanityImage
  }
  services?: Array<{
    icon?: string
    title?: string
    blurb?: string
    bullets?: string[]
  }>
  steps?: Array<{
    number?: string
    title?: string
    description?: string
  }>
  servicesImage?: SanityImage
  stepsImage?: SanityImage
  experience?: Array<{
    organization?: string
    location?: string
    role?: string
    start?: string
    end?: string
    bullets?: string[]
    group?: 'church' | 'artist'
  }>
  experienceCallout?: string
  rig?: Array<{label?: string; value?: string}>
  recordings?: Array<{
    label?: string
    date?: string
    youtubeId?: string
    startSeconds?: number
  }>
  recordingsCaption?: string
  faq?: Array<{question?: string; answer?: string}>
  cta?: {
    heading?: string
    body?: string
    email?: string
    emailSubject?: string
    instagram?: string
    resumeUrl?: string
  }
}

export type SanityTestimonial = {
  name: string
  role?: string
  date?: string
  platform?: string
  quote: string
  category?: 'events' | 'worship'
  rating?: number
}
