import React, { MouseEvent, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  HelpCircle,
  MessageSquare,
  ShoppingBag,
} from 'lucide-react';
import {
  BlogPost,
  getBlogPostBySlug,
  getBlogPostUrl,
} from '../data/blogPosts';
import { canonicalizeUrl, escapeJsonLd, SEO_CONFIG } from '../lib/seoConfig';
import BrandWordmark from './BrandWordmark';
import Footer from './Footer';
import { useChristmasMode } from '../hooks/useChristmasMode';
import { ChristmasHeaderLights } from './ChristmasDecorations';

interface BlogArticlePageProps {
  post: BlogPost;
  onNavigateToStore: (targetCategory?: string, targetTab?: string) => void;
}

export default function BlogArticlePage({
  post,
  onNavigateToStore,
}: BlogArticlePageProps) {
  const { christmasEnabled } = useChristmasMode();
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  const navigate = (e: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (href.startsWith('/')) {
      e.preventDefault();
      window.history.pushState({}, '', href);
      window.dispatchEvent(new PopStateEvent('popstate'));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const relatedPosts = post.relatedSlugs
    .map((slug) => getBlogPostBySlug(slug))
    .filter((p): p is BlogPost => Boolean(p));

  const postUrl = getBlogPostUrl(post.slug);

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: canonicalizeUrl('/') },
      { '@type': 'ListItem', position: 2, name: 'Blog', item: canonicalizeUrl('/blog') },
      { '@type': 'ListItem', position: 3, name: post.title, item: postUrl },
    ],
  };

  const articleSchema = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: post.title,
    description: post.metaDescription,
    datePublished: post.publishedAt,
    dateModified: post.updatedAt,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': postUrl,
    },
    author: {
      '@type': 'Organization',
      name: post.author,
    },
    publisher: {
      '@type': 'Organization',
      name: SEO_CONFIG.brandName,
      url: canonicalizeUrl('/'),
      logo: {
        '@type': 'ImageObject',
        url: canonicalizeUrl(SEO_CONFIG.logoPath),
      },
    },
    image: canonicalizeUrl(SEO_CONFIG.logoPath),
  };

  const faqSchema =
    post.faqs.length > 0
      ? {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: post.faqs.map((faq) => ({
            '@type': 'Question',
            name: faq.question,
            acceptedAnswer: {
              '@type': 'Answer',
              text: faq.answer,
            },
          })),
        }
      : null;

  return (
    <div className="min-h-screen bg-[#070D1E] text-slate-100 font-sans selection:bg-amber-400 selection:text-slate-950">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: escapeJsonLd(breadcrumbSchema) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: escapeJsonLd(articleSchema) }}
      />
      {faqSchema && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: escapeJsonLd(faqSchema) }}
        />
      )}

      {/* Header */}
      <header className="sticky top-0 z-50 bg-[#070D1E]/95 backdrop-blur-md border-b border-slate-800/80">
        <div className="container mx-auto px-4 h-16 flex items-center justify-between gap-4">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onNavigateToStore();
            }}
            className="flex items-center gap-2 hover:opacity-95 transition-opacity"
          >
            <BrandWordmark size="md" showSantaHat={christmasEnabled} />
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-semibold text-slate-300">
            <a href="/data-bundle-prices" onClick={(e) => navigate(e, '/data-bundle-prices')} className="hover:text-amber-400 transition-colors">Prices</a>
            <a href="/mtn-data-bundles" onClick={(e) => navigate(e, '/mtn-data-bundles')} className="hover:text-amber-400 transition-colors">MTN</a>
            <a href="/telecel-data-bundles" onClick={(e) => navigate(e, '/telecel-data-bundles')} className="hover:text-amber-400 transition-colors">Telecel</a>
            <a href="/airteltigo-data-bundles" onClick={(e) => navigate(e, '/airteltigo-data-bundles')} className="hover:text-amber-400 transition-colors">AT</a>
            <a href="/blog" onClick={(e) => navigate(e, '/blog')} className="text-amber-400">Blog</a>
          </nav>

          <button
            type="button"
            onClick={() => onNavigateToStore(undefined, post.cta.targetTab)}
            className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs sm:text-sm inline-flex items-center gap-2 transition-colors cursor-pointer"
          >
            <ShoppingBag className="w-4 h-4" />
            <span>Open Store</span>
          </button>
        </div>
        <ChristmasHeaderLights enabled={christmasEnabled} />
      </header>

      {/* Breadcrumbs */}
      <div className="bg-[#0A1226] border-b border-slate-800/60 py-2.5">
        <div className="container mx-auto px-4 max-w-3xl">
          <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-xs text-slate-400 flex-wrap">
            <a href="/" onClick={(e) => navigate(e, '/')} className="hover:text-amber-400 transition-colors">
              Home
            </a>
            <ChevronRight className="w-3 h-3 text-slate-600 shrink-0" />
            <a href="/blog" onClick={(e) => navigate(e, '/blog')} className="hover:text-amber-400 transition-colors">
              Blog
            </a>
            <ChevronRight className="w-3 h-3 text-slate-600 shrink-0" />
            <span className="text-amber-400 font-semibold line-clamp-1" aria-current="page">
              {post.title}
            </span>
          </nav>
        </div>
      </div>

      {/* Article Content */}
      <main className="container mx-auto max-w-3xl px-4 py-10 sm:py-14">
        <article className="space-y-10">
          <header className="space-y-4 pb-8 border-b border-slate-800">
            <p className="text-xs font-semibold text-amber-400">
              {post.categoryLabel}
              <span className="text-slate-600 mx-1.5">·</span>
              <span className="text-slate-400 font-normal">{post.readMinutes} min read</span>
              <span className="text-slate-600 mx-1.5">·</span>
              <time dateTime={post.publishedAt} className="text-slate-400 font-normal">
                Published {post.publishedAt}
              </time>
            </p>
            <h1 className="text-3xl sm:text-4xl font-black text-white leading-tight tracking-tight">
              {post.title}
            </h1>
            <p className="text-base sm:text-lg text-slate-300 leading-relaxed">
              {post.excerpt}
            </p>
            <p className="text-xs text-slate-500">
              By {post.author}
              <span className="mx-1.5">·</span>
              Updated {post.updatedAt}
            </p>
          </header>

          {/* Sections */}
          <div className="space-y-10">
            {post.sections.map((section, idx) => (
              <section key={idx} className="space-y-4">
                <h2 className="text-2xl font-black text-white tracking-tight">
                  {section.heading}
                </h2>
                {section.paragraphs.map((para, pIdx) => (
                  <p key={pIdx} className="text-base text-slate-300 leading-relaxed">
                    {para}
                  </p>
                ))}
                {section.bullets && section.bullets.length > 0 && (
                  <ul className="space-y-2.5 pl-5 list-disc text-slate-300 text-base leading-relaxed">
                    {section.bullets.map((b, bIdx) => (
                      <li key={bIdx}>{b}</li>
                    ))}
                  </ul>
                )}
                {section.steps && section.steps.length > 0 && (
                  <ol className="space-y-3 pt-1">
                    {section.steps.map((step, sIdx) => (
                      <li
                        key={sIdx}
                        className="flex items-start gap-3.5 p-4 rounded-xl bg-[#0D1527] border border-slate-800"
                      >
                        <span className="w-7 h-7 rounded-lg bg-amber-400/15 border border-amber-400/30 text-amber-400 font-black text-xs flex items-center justify-center shrink-0 mt-0.5">
                          {sIdx + 1}
                        </span>
                        <span className="text-sm sm:text-base text-slate-200 leading-relaxed">
                          {step}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
                {section.tip && (
                  <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/25 text-sm text-amber-100 leading-relaxed">
                    <strong className="text-amber-300">Tip:</strong> {section.tip}
                  </div>
                )}
              </section>
            ))}
          </div>

          {/* Primary Action Card */}
          <section className="p-6 sm:p-8 rounded-2xl bg-[#0D1527] border border-amber-500/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-5">
            <div className="space-y-1.5">
              <h2 className="text-xl font-black text-white">{post.cta.label}</h2>
              <p className="text-sm text-slate-300">{post.cta.description}</p>
            </div>
            <a
              href={post.cta.href}
              onClick={(e) => navigate(e, post.cta.href)}
              className="shrink-0 inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-sm transition-colors"
            >
              <span>View Packages</span>
              <ArrowRight className="w-4 h-4" />
            </a>
          </section>

          {/* FAQs */}
          {post.faqs.length > 0 && (
            <section className="space-y-4">
              <h2 className="text-2xl font-black text-white tracking-tight">
                Frequently Asked Questions
              </h2>
              <div className="space-y-3">
                {post.faqs.map((faq, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl bg-[#0D1527] border border-slate-800 overflow-hidden"
                  >
                    <button
                      type="button"
                      onClick={() => setOpenFaq(openFaq === idx ? null : idx)}
                      className="w-full p-4 text-left flex items-center justify-between gap-4 font-bold text-sm sm:text-base text-white hover:text-amber-300 transition-colors cursor-pointer"
                    >
                      <span className="flex items-center gap-2.5">
                        <HelpCircle className="w-4 h-4 text-amber-400 shrink-0" />
                        <span>{faq.question}</span>
                      </span>
                      <ChevronDown
                        className={`w-4 h-4 text-slate-400 shrink-0 transition-transform ${
                          openFaq === idx ? 'rotate-180 text-amber-400' : ''
                        }`}
                      />
                    </button>
                    {openFaq === idx && (
                      <div className="px-4 pb-4 pt-1 text-sm text-slate-300 leading-relaxed border-t border-slate-800/70">
                        {faq.answer}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Related Articles */}
          {relatedPosts.length > 0 && (
            <section className="space-y-4 pt-6 border-t border-slate-800">
              <h2 className="text-xl font-black text-white">Related Guides &amp; Tutorials</h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {relatedPosts.map((rp) => (
                  <a
                    key={rp.slug}
                    href={`/blog/${rp.slug}`}
                    onClick={(e) => navigate(e, `/blog/${rp.slug}`)}
                    className="p-4 rounded-xl bg-[#0D1527] border border-slate-800 hover:border-amber-400/40 transition-colors space-y-2 block"
                  >
                    <p className="text-[11px] font-semibold text-amber-400">{rp.categoryLabel}</p>
                    <h3 className="text-sm font-bold text-white leading-snug">{rp.title}</h3>
                  </a>
                ))}
              </div>
            </section>
          )}

          {/* WhatsApp Follow CTA */}
          <section className="p-5 rounded-xl bg-[#0A1226] border border-emerald-500/25 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <p className="text-sm text-slate-300">
              <strong className="text-white">Stay updated:</strong> {SEO_CONFIG.whatsappChannelDescription}
            </p>
            <a
              href={SEO_CONFIG.whatsappChannelUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-white font-bold text-xs transition-colors"
            >
              <MessageSquare className="w-4 h-4" />
              <span>Join Our WhatsApp Channel</span>
            </a>
          </section>

          <div className="pt-2">
            <a
              href="/blog"
              onClick={(e) => navigate(e, '/blog')}
              className="inline-flex items-center gap-2 text-sm font-bold text-amber-400 hover:text-amber-300 transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to All Blog Articles</span>
            </a>
          </div>
        </article>
      </main>

      <Footer />
    </div>
  );
}
