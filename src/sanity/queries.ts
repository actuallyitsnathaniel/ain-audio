import {defineQuery} from 'groq'

export const AUDIO_SITE_QUERY = defineQuery(`*[_type == "site" && key == "audio"][0]{
  name, headline, description, about,
  links[]{label, url},
  hire{headline, lead, produceMix, mixOnly, mastering, scope, payment, mailto, primaryCta, soundBetterCta},
  seo
}`)

export const AUDIO_PROJECTS_QUERY = defineQuery(`*[_type == "project" && discipline == "audio" && "site-audio" in sites[]._ref]
  | order(sortOrder asc){
    _id,
    title,
    "slug": slug.current,
    subtitle,
    roles,
    summary,
    image,
    videos[]{url, aspectRatio}
  }`)

export const AUDIO_RELEASES_QUERY = defineQuery(`*[_type == "release" && defined(project)]
  | order(sortOrder asc){
    _id,
    title,
    "slug": slug.current,
    releaseType,
    note,
    cover,
    links[]{platform, url},
    "projectSlug": project->slug.current
  }`)

export const AUDIO_PRESS_QUERY = defineQuery(`*[_type == "pressItem" && site._ref == "site-audio"] | order(_createdAt asc){
  title, source, url
}`)

export const AUDIO_POLICY_QUERY = defineQuery(`*[_type == "page" && slug.current == "usage-and-ai-policy"][0]{
  title, summary, body, seo
}`)

export const WORSHIP_PAGE_QUERY = defineQuery(`*[_type == "worshipPage" && _id == "worshipPage"][0]{
  seo,
  ogImage,
  hero{
    eyebrow,
    headlineLines,
    subhead,
    ctaLabel,
    secondaryCtaLabel,
    image
  },
  services[]{icon, title, blurb, bullets},
  servicesImage,
  steps[]{number, title, description},
  stepsImage,
  experience[]{organization, location, role, start, end, bullets, group},
  experienceCallout,
  rig[]{label, value},
  recordings[]{label, date, youtubeId, startSeconds},
  recordingsCaption,
  faq[]{question, answer},
  cta{
    heading,
    body,
    email,
    emailSubject,
    instagram,
    "resumeUrl": resumeFile.asset->url
  }
}`)

export const WORSHIP_TESTIMONIALS_QUERY = defineQuery(
  `*[_type == "testimonial" && category == "worship"] | order(_createdAt desc){
    name, role, date, platform, quote, category, rating
  }`,
)
