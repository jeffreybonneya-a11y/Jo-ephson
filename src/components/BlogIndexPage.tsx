import React, { useState, MouseEvent } from 'react';
import {
  ArrowRight,
  BookOpen,
  ChevronRight,
  MessageSquare,
  ShoppingBag,
} from 'lucide-react';
import {
  BLOG_CATEGORIES,
  BlogCategory,
  getAllPublishedBlogPosts,
} from '../data/blogPosts';
import { canonicalizeUrl, escapeJsonLd, SEO_CONFIG } from '../lib/seoConfig';
import BrandWordmark from './BrandWordmark';
import Footer from './Footer';
import { useChristmasMode } from '../hooks/useChristmasMode';
import { ChristmasHeaderLights } from './ChristmasDecorations';

interface BlogIndexPageProps {
  mode?: 'blog' | 'tutorials';
  onNavigateToStore: (targetCategory?: string, targetTab?: string) => void;
}

export default function BlogIndexPage({
  mode = 'blog',
  onNavigateToStore,
}: BlogIndexPageProps) {
  const { christmasEnabled } = useChristmasMode();
  const isTutorials = mode === 'tutorials';
  const [selectedCategory, setSelectedCategory] = useState<BlogCategory | 'all'>(
    isTutorials ? 'tutorial' : 'all'
  );

  const allPosts = getAllPublishedBlogPosts();
  const filteredPosts =
    selectedCategory === 'all'
      ? allPosts
      : allPosts.filter((post) => post.category === selectedCategory);

  const pagePath = isTutorials ? '/tutorials' : '/blog';
  const pageTitle = isTutorials
    ? 'Data & Payment Tutorials'
    : 'DataGhanaNow Blog & Guides';
  const pageDesc = isTutorials
    ? 'Step-by-step Ghana tutorials on checking MTN, Telecel, and AT data balances, paying safely with Mobile Money, tracking orders, and ordering without login.'
    : 'Original guides, live pricing tips, Mobile Money tutorials, WAEC checker help, and reseller resources for mobile data users in Ghana.';

  const navigate = (e: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (href.startsWith('/')) {
      e.preventDefault();
      window.history.pushState({}, '', href);
      window.dispatchEvent(new PopStateEvent('popstate'));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: canonicalizeUrl('/') },
      {
        '@type': 'ListItem',
        position: 2,
        name: isTutorials ? 'Tutorials' : 'Blog',
        item: canonicalizeUrl(pagePath),
      },
    ],
  };

  const collectionSchema = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: pageTitle,
    description: pageDesc,
    url: canonicalizeUrl(pagePath),
    publisher: {
      '@type': 'Organization',
      name: SEO_CONFIG.brandName,
      url: canonicalizeUrl('/'),
    },
  };

  return (
    <div className="min-h-screen bg-[#070D1E] text-slate-100 font-sans selection:bg-amber-400 selection:text-slate-950">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: escapeJsonLd(breadcrumbSchema) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: escapeJsonLd(collectionSchema) }}
      />

      {/* Sticky Header */}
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
            <a href="/blog" onClick={(e) => navigate(e, '/blog')} className={isTutorials ? 'hover:text-amber-400 transition-colors' : 'text-amber-400'}>Blog</a>
            <a href="/tutorials" onClick={(e) => navigate(e, '/tutorials')} className={isTutorials ? 'text-amber-400' : 'hover:text-amber-400 transition-colors'}>Tutorials</a>
          </nav>

          <button
            type="button"
            onClick={() => onNavigateToStore()}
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
        <div className="container mx-auto px-4 max-w-6xl">
          <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-xs text-slate-400">
            <a href="/" onClick={(e) => navigate(e, '/')} className="hover:text-amber-400 transition-colors">
              Home
            </a>
            <ChevronRight className="w-3 h-3 text-slate-600 shrink-0" />
            <span className="text-amber-400 font-semibold" aria-current="page">
              {isTutorials ? 'Tutorials' : 'Blog'}
            </span>
          </nav>
        </div>
      </div>

      {/* Hero Header */}
      <section className="py-12 sm:py-16 px-4 border-b border-slate-800/60">
        <div className="container mx-auto max-w-6xl">
          <p className="text-xs font-black uppercase tracking-widest text-amber-400 mb-3 flex items-center gap-2">
            <BookOpen className="w-4 h-4" />
            <span>{isTutorials ? 'Step-by-Step How-To Library' : 'Guides · Pricing · Tutorials'}</span>
          </p>
          <h1 className="text-3xl sm:text-4xl lg:text-5xl font-black text-white tracking-tight mb-4">
            {pageTitle}
          </h1>
          <p className="text-base sm:text-lg text-slate-300 max-w-2xl leading-relaxed">
            {pageDesc}
          </p>

          {/* Filter Tabs */}
          <div className="mt-8 flex flex-wrap gap-2">
            {BLOG_CATEGORIES.map((cat) => {
              const active = selectedCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategory(cat.id)}
                  className={`px-4 py-2 rounded-lg text-xs font-bold transition-colors cursor-pointer border ${
                    active
                      ? 'bg-amber-400 text-slate-950 border-amber-400'
                      : 'bg-[#0D1527] text-slate-300 border-slate-800 hover:border-amber-400/50 hover:text-white'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Articles Grid */}
      <main className="container mx-auto max-w-6xl px-4 py-12 space-y-14">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredPosts.map((post) => (
            <article
              key={post.slug}
              className="flex flex-col justify-between bg-[#0D1527] border border-slate-800 hover:border-amber-400/40 rounded-2xl p-6 transition-colors"
            >
              <div className="space-y-3">
                <p className="text-xs font-semibold text-amber-400">
                  {post.categoryLabel}
                  <span className="text-slate-600 mx-1.5">·</span>
                  <span className="text-slate-400 font-normal">{post.readMinutes} min read</span>
                </p>
                <h2 className="text-lg font-black text-white leading-snug">
                  <a
                    href={`/blog/${post.slug}`}
                    onClick={(e) => navigate(e, `/blog/${post.slug}`)}
                    className="hover:text-amber-300 transition-colors"
                  >
                    {post.title}
                  </a>
                </h2>
                <p className="text-sm text-slate-400 leading-relaxed">
                  {post.excerpt}
                </p>
              </div>

              <div className="pt-5 mt-5 border-t border-slate-800/80 flex items-center justify-between text-xs">
                <time dateTime={post.publishedAt} className="text-slate-500">
                  {post.publishedAt}
                </time>
                <a
                  href={`/blog/${post.slug}`}
                  onClick={(e) => navigate(e, `/blog/${post.slug}`)}
                  className="text-amber-400 hover:text-amber-300 font-bold inline-flex items-center gap-1"
                >
                  <span>Read Guide</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </a>
              </div>
            </article>
          ))}
        </div>

        {/* WhatsApp Community Banner */}
        <section className="rounded-2xl bg-[#0D1527] border border-emerald-500/30 p-6 sm:p-8 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
          <div className="space-y-2 max-w-xl">
            <h2 className="text-xl font-black text-white">
              Get Data Offers &amp; Updates on WhatsApp
            </h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              {SEO_CONFIG.whatsappChannelDescription}
            </p>
          </div>
          <a
            href={SEO_CONFIG.whatsappChannelUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 inline-flex items-center gap-2.5 px-6 py-3 rounded-xl bg-[#16A34A] hover:bg-[#15803D] text-white font-bold text-sm transition-colors"
          >
            <MessageSquare className="w-4 h-4" />
            <span>Join Our WhatsApp Channel</span>
          </a>
        </section>
      </main>

      <Footer />
    </div>
  );
}
