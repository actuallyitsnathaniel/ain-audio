import { useHead } from "@unhead/react";

interface SEOProps {
  title?: string;
  description?: string;
  image?: string;
  url?: string;
  type?: "website" | "music.album" | "music.song" | "profile";
  jsonLd?: object;
}

const SEO = ({
  title = "actuallyitsnathaniel - Music Producer & Audio Engineer",
  description = "Professional music producer and audio engineer specializing in modern production, mixing, and sound design. Explore my portfolio of projects and collaborations.",
  image = "https://audio.actuallyitsnathaniel.com/og-image.png",
  url = "https://audio.actuallyitsnathaniel.com",
  type = "website",
  jsonLd,
}: SEOProps) => {
  const fullTitle = title.includes("actuallyitsnathaniel")
    ? title
    : `${title} | actuallyitsnathaniel`;

  useHead({
    title: fullTitle,
    meta: [
      { name: "title", content: fullTitle },
      { name: "description", content: description },
      { name: "robots", content: "index, follow" },
      { name: "language", content: "English" },
      { name: "author", content: "Nathaniel Bowman" },
      { property: "og:type", content: type },
      { property: "og:url", content: url },
      { property: "og:title", content: fullTitle },
      { property: "og:description", content: description },
      { property: "og:image", content: image },
      { property: "og:site_name", content: "actuallyitsnathaniel" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:url", content: url },
      { name: "twitter:title", content: fullTitle },
      { name: "twitter:description", content: description },
      { name: "twitter:image", content: image },
    ],
    link: [{ rel: "canonical", href: url }],
    script: jsonLd
      ? [{ type: "application/ld+json", textContent: JSON.stringify(jsonLd) }]
      : [],
  });

  return null;
};

export default SEO;
