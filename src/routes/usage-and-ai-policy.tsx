import {useEffect, useState, type ReactNode} from 'react'
import {PortableText} from '@portabletext/react'
import type {PortableTextBlock} from '@portabletext/react'
import {DawShell} from '../daw/DawShell'
import SEO from '../components/seo'
import {fetchPolicyPage} from '../sanity/fetch'
import {Link} from "react-router-dom"

const CONTACT_EMAIL = 'nathanielrbowman@gmail.com'

const linkClass =
  'italic underline underline-offset-2 text-accent focus:outline-none focus-visible:ring-1 focus-visible:ring-daw-text'

type Section = {heading: string; body?: string; list?: string[]}

const fallbackSections: Section[] = [
  {
    heading: 'Copyright',
    body: 'All music, audio recordings, compositions, lyrics, and stems on this site are the original work of Nathaniel Riley Bowman, professionally known as "actually-its-nathaniel" (the "Artist"). All rights reserved.',
  },
  {
    heading: 'Associated work',
    body: 'This policy applies in full to every work listed anywhere on this site — including all releases, discography, project pages, collaborations, and press materials. Any associated work referenced here abides by this same Usage & AI Policy, regardless of where it is hosted or embedded.',
  },
  {
    heading: 'Permitted use',
    body: "You may listen to the Artist's music for personal, non-commercial enjoyment, or as explicitly licensed in writing by the Artist. No other rights are granted.",
  },
  {
    heading: 'No AI / ML grant',
    body: "Nothing on this site grants permission to use the Artist's work for artificial intelligence or machine learning training, fine-tuning, evaluation, or dataset creation. No such right is implied by access, streaming, or download.",
  },
  {
    heading: 'You may NOT',
    list: [
      "Include the Artist's audio, compositions, or lyrics in any AI or ML dataset.",
      "Use the Artist's work to train, fine-tune, or evaluate any AI or ML model.",
      'Build tools or services that generate music "in the style of actually-its-nathaniel" or otherwise imitate the Artist\'s sound, voice, or production.',
    ],
  },
  {
    heading: 'Licensing',
    body: "Any license to the Artist's work — present or future — excludes AI and ML rights unless those rights are explicitly granted in writing by the Artist.",
  },
  {
    heading: 'Agreement',
    body: "By accessing, streaming, or downloading the Artist's work, you agree to this policy. Unauthorized use may violate the Artist's rights and applicable laws, and will be pursued to the fullest extent of the law.",
  },
]

const portableComponents = {
  block: {
    h2: ({children}: {children?: ReactNode}) => (
      <h2 className="font-mono text-accent uppercase tracking-widest text-[12px] mb-2 mt-6 first:mt-0">
        {children}
      </h2>
    ),
    normal: ({children}: {children?: ReactNode}) => (
      <p className="text-daw-text leading-relaxed mb-4">{children}</p>
    ),
  },
  list: {
    bullet: ({children}: {children?: ReactNode}) => (
      <ul className="list-disc list-inside text-daw-text leading-relaxed space-y-1 mb-4">
        {children}
      </ul>
    ),
  },
}

const UsageAndAiPolicy = () => {
  const [body, setBody] = useState<PortableTextBlock[] | null>(null)
  const [seo, setSeo] = useState({
    title: 'Usage & AI Policy',
    description:
      'The music of actually-its-nathaniel (Nathaniel Riley Bowman) is not licensed for AI or machine learning training. Read the full usage and AI policy.',
  })

  useEffect(() => {
    let cancelled = false
    fetchPolicyPage()
      .then((page) => {
        if (cancelled || !page?.body?.length) return
        setBody(page.body as PortableTextBlock[])
        setSeo((prev) => ({
          title: page.seo?.title || page.title || prev.title,
          description: page.seo?.description || page.summary || prev.description,
        }))
      })
      .catch((error) => {
        console.warn('[sanity] policy page fallback', error)
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <DawShell>
      <SEO
        title={seo.title}
        description={seo.description}
        url="https://audio.actuallyitsnathaniel.com/usage-and-ai-policy"
      />
      <main className="relative z-1 flex justify-center px-6 pt-24 pb-16">
        <article className="max-w-3xl w-full rounded-[4px] border border-line bg-panel p-8 md:p-10 text-left">
          <header className="text-center pb-6 mb-6 border-b border-line">
            <h1 className="text-4xl md:text-5xl font-extrabold tracking-[-0.02em]">
              usage &amp; ai policy
            </h1>
            <p className="mt-3 text-dim">
              Nathaniel Riley Bowman, professionally known as
              &nbsp;&ldquo;actually-its-nathaniel&rdquo;
            </p>
          </header>

          {body ? (
            <div className="md:columns-2 md:gap-8">
              <PortableText value={body} components={portableComponents} />
            </div>
          ) : (
            <div className="md:columns-2 md:gap-8">
              {fallbackSections.map(({heading, body: sectionBody, list}) => (
                <section key={heading} className="mb-6 break-inside-avoid">
                  <h2 className="font-mono text-accent uppercase tracking-widest text-[12px] mb-2">
                    {heading}
                  </h2>
                  {sectionBody && (
                    <p className="text-daw-text leading-relaxed">{sectionBody}</p>
                  )}
                  {list && (
                    <ul className="list-disc list-inside text-daw-text leading-relaxed space-y-1">
                      {list.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
              <section className="mb-6 break-inside-avoid">
                <h2 className="font-mono text-accent uppercase tracking-widest text-[12px] mb-2">
                  Inquiries
                </h2>
                <p className="text-daw-text leading-relaxed">
                  Research, licensing, or technology inquiries require written approval. Direct all
                  inquiries to the Artist at&nbsp;
                  <a className={linkClass} href={`mailto:${CONTACT_EMAIL}`}>
                    {CONTACT_EMAIL}
                  </a>
                  .
                </p>
              </section>

              <section className="mb-6 break-inside-avoid">
                <h2 className="font-mono text-accent uppercase tracking-widest text-[12px] mb-2">
                  Studio users
                </h2>
                <p className="text-daw-text leading-relaxed">
                  If you import or create material in the interactive studio, see
                  also the{" "}
                  <Link className="text-accent underline underline-offset-2 hover:text-daw-text" to="/disclaimer">
                    studio disclaimer
                  </Link>
                  .
                </p>
              </section>

            </div>
          )}
        </article>
      </main>
    </DawShell>
  )
}

export default UsageAndAiPolicy
