import { MouseEvent } from 'react';
import { MessageSquare, Phone, Mail, MapPin, Clock } from 'lucide-react';
import { useBranding } from '@/src/hooks/useBranding';
import { SEO_CONFIG } from '@/src/lib/seoConfig';
import BrandWordmark from './BrandWordmark';

export default function Footer() {
  const { branding } = useBranding();

  const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>, path: string) => {
    if (path.startsWith('/')) {
      e.preventDefault();
      window.history.pushState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleTrackOrder = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (window.location.pathname !== '/') {
      window.history.pushState({}, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
    window.setTimeout(() => {
      window.dispatchEvent(new Event('NAVIGATE_TO_HISTORY'));
    }, 50);
  };

  const handleAgentStore = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (window.location.pathname !== '/') {
      window.history.pushState({}, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
    window.setTimeout(() => {
      window.dispatchEvent(new Event('NAVIGATE_TO_AGENT_STORE'));
    }, 50);
  };

  const handleNetworkOffersClick = (
    e: MouseEvent<HTMLAnchorElement>,
    networkSlug: 'mtn' | 'airteltigo' | 'telecel',
    tabName: 'MTN' | 'AirtelTigo' | 'Telecel'
  ) => {
    // Allow Cmd/Ctrl/Shift/Alt/middle-click to open directly in a new tab
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    e.preventDefault();
    const targetUrl = `/?network=${networkSlug}#bundle-tabs`;
    const isOnHome = window.location.pathname === '/' || window.location.pathname === '/index.html';

    window.history.pushState({}, '', targetUrl);
    if (!isOnHome) {
      window.sessionStorage.setItem('preferred_bundle_tab', tabName);
      window.dispatchEvent(new PopStateEvent('popstate'));
      return;
    }

    // Already on homepage: switch network & scroll directly without reloading
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new CustomEvent('SELECT_BUNDLE_TAB', { detail: { tab: tabName, scroll: true } }));
  };

  return (
    <footer className="bg-[#060B1A] text-slate-300 border-t border-slate-800/80 relative z-20">
      <div className="container mx-auto px-4 max-w-7xl py-12 sm:py-16">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-10 mb-12">
          {/* Column 1: Brand & Official WhatsApp Channel */}
          <div className="space-y-5">
            <a
              href="/"
              onClick={(e) => handleLinkClick(e, '/')}
              className="inline-flex items-center gap-3 hover:opacity-95 transition-opacity"
              aria-label={SEO_CONFIG.brandName}
            >
              {!branding.logoUrl ||
              branding.logoUrl === '/dataghananow-logo.png' ||
              branding.logoUrl === '/dataghananow-logo.svg' ? (
                <BrandWordmark size="md" />
              ) : (
                <img
                  src={branding.logoUrl}
                  alt={SEO_CONFIG.brandName}
                  referrerPolicy="no-referrer"
                  className="h-10 w-auto max-w-[210px] object-contain shrink-0"
                />
              )}
            </a>

            <div className="space-y-2">
              <p className="text-sm font-black text-white tracking-tight">
                {SEO_CONFIG.brandName}
              </p>
              <p className="text-sm text-slate-400 leading-relaxed max-w-xs">
                {SEO_CONFIG.brandDescription}
              </p>
            </div>

            <div className="space-y-2 pt-1">
              <a
                href={SEO_CONFIG.whatsappChannelUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-white font-bold text-xs sm:text-sm transition-colors shadow-sm"
              >
                <MessageSquare className="w-4 h-4 shrink-0" />
                <span>Join Our WhatsApp Channel</span>
              </a>
              <p className="text-xs text-slate-400 leading-relaxed">
                {SEO_CONFIG.whatsappChannelDescription}
              </p>
            </div>
          </div>

          {/* Column 2: Quick Links */}
          <div>
            <h3 className="text-amber-400 font-black mb-5 text-xs uppercase tracking-widest">
              Quick Links
            </h3>
            <ul className="space-y-3 text-sm">
              <li>
                <a href="/" onClick={(e) => handleLinkClick(e, '/')} className="text-slate-300 hover:text-amber-300 transition-colors">
                  Home
                </a>
              </li>
              <li>
                <a href="/?track=1" onClick={handleTrackOrder} className="text-slate-300 hover:text-amber-300 transition-colors">
                  Track Order
                </a>
              </li>
              <li>
                <a href="/data-reseller-ghana" onClick={(e) => handleLinkClick(e, '/data-reseller-ghana')} className="text-slate-300 hover:text-amber-300 transition-colors">
                  Agent Store
                </a>
              </li>
              <li>
                <a href="/blog" onClick={(e) => handleLinkClick(e, '/blog')} className="text-slate-300 hover:text-amber-300 transition-colors">
                  Blog
                </a>
              </li>
              <li>
                <a href="/tutorials" onClick={(e) => handleLinkClick(e, '/tutorials')} className="text-slate-300 hover:text-amber-300 transition-colors">
                  Tutorials
                </a>
              </li>
              <li>
                <a href="/faqs" onClick={(e) => handleLinkClick(e, '/faqs')} className="text-slate-300 hover:text-amber-300 transition-colors">
                  FAQs
                </a>
              </li>
              <li>
                <a href="/about" onClick={(e) => handleLinkClick(e, '/about')} className="text-slate-300 hover:text-amber-300 transition-colors">
                  About Us
                </a>
              </li>
              <li>
                <a href="/contact" onClick={(e) => handleLinkClick(e, '/contact')} className="text-slate-300 hover:text-amber-300 transition-colors">
                  Contact Us
                </a>
              </li>
            </ul>
          </div>

          {/* Column 3: Data Bundles */}
          <div>
            <h3 className="text-amber-400 font-black mb-5 text-xs uppercase tracking-widest">
              Data Bundles
            </h3>
            <ul className="space-y-3 text-sm">
              <li>
                <a
                  href="/?network=mtn#bundle-tabs"
                  onClick={(e) => handleNetworkOffersClick(e, 'mtn', 'MTN')}
                  className="text-slate-300 hover:text-amber-300 transition-colors"
                >
                  MTN UP2U
                </a>
              </li>
              <li>
                <a
                  href="/?network=airteltigo#bundle-tabs"
                  onClick={(e) => handleNetworkOffersClick(e, 'airteltigo', 'AirtelTigo')}
                  className="text-slate-300 hover:text-amber-300 transition-colors"
                >
                  AirtelTigo iShare
                </a>
              </li>
              <li>
                <a
                  href="/?network=telecel#bundle-tabs"
                  onClick={(e) => handleNetworkOffersClick(e, 'telecel', 'Telecel')}
                  className="text-slate-300 hover:text-amber-300 transition-colors"
                >
                  Telecel Bundle
                </a>
              </li>
            </ul>
          </div>

          {/* Column 4: Contact Us (Verified Repository Details Only) */}
          <div>
            <h3 className="text-amber-400 font-black mb-5 text-xs uppercase tracking-widest">
              Contact Us
            </h3>
            <ul className="space-y-4 text-sm">
              <li>
                <a
                  href={`mailto:${SEO_CONFIG.contact.email}`}
                  className="flex items-start gap-3 text-slate-300 hover:text-amber-300 transition-colors"
                >
                  <Mail className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span className="break-all">{SEO_CONFIG.contact.email}</span>
                </a>
              </li>
              <li>
                <a
                  href={SEO_CONFIG.contact.phoneHref}
                  className="flex items-center gap-3 text-slate-300 hover:text-amber-300 transition-colors"
                >
                  <Phone className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>{SEO_CONFIG.contact.phoneDisplay}</span>
                </a>
              </li>
              <li>
                <a
                  href={SEO_CONFIG.contact.whatsappUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-3 text-emerald-400 hover:text-emerald-300 font-semibold transition-colors"
                >
                  <MessageSquare className="w-4 h-4 shrink-0" />
                  <span>WhatsApp: {SEO_CONFIG.contact.phoneLocal}</span>
                </a>
              </li>
              <li className="flex items-center gap-3 text-slate-300">
                <MapPin className="w-4 h-4 text-amber-400 shrink-0" />
                <span>{SEO_CONFIG.contact.location}</span>
              </li>
              <li className="flex items-center gap-3 text-slate-400 text-xs">
                <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                <span>{SEO_CONFIG.contact.supportHours}</span>
              </li>
            </ul>

            <div className="pt-5 mt-5 border-t border-slate-800/80 flex flex-wrap gap-x-4 gap-y-2 text-xs text-slate-400">
              <a href="/results-checker" onClick={(e) => handleLinkClick(e, '/results-checker')} className="hover:text-amber-300 transition-colors">
                WAEC Checkers
              </a>
              <a href="/booking-codes" onClick={(e) => handleLinkClick(e, '/booking-codes')} className="hover:text-amber-300 transition-colors">
                Booking Codes
              </a>
              <a href="/game-coins" onClick={(e) => handleLinkClick(e, '/game-coins')} className="hover:text-amber-300 transition-colors">
                Game Coins
              </a>
              <a href="/pc-games" onClick={(e) => handleLinkClick(e, '/pc-games')} className="hover:text-amber-300 transition-colors">
                PC Games
              </a>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent('OPEN_APP_DOWNLOAD_MODAL'))}
                className="text-amber-400 hover:text-amber-300 transition-colors font-semibold cursor-pointer"
              >
                Android App
              </button>
              <a href="/data-reseller-ghana" onClick={handleAgentStore} className="hover:text-amber-300 transition-colors">
                Open Agent Dashboard
              </a>
            </div>
          </div>
        </div>

        {/* Bottom Copyright & Policy Bar */}
        <div className="pt-8 border-t border-slate-800/80 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-400">
          <p>
            &copy; {new Date().getFullYear()} {SEO_CONFIG.brandName}. All rights reserved.
          </p>
          <nav aria-label="Legal" className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2">
            <a href="/terms" onClick={(e) => handleLinkClick(e, '/terms')} className="hover:text-amber-300 transition-colors">
              Terms and Conditions
            </a>
            <a href="/privacy" onClick={(e) => handleLinkClick(e, '/privacy')} className="hover:text-amber-300 transition-colors">
              Privacy Policy
            </a>
            <a href="/refund-policy" onClick={(e) => handleLinkClick(e, '/refund-policy')} className="hover:text-amber-300 transition-colors">
              Refund Policy
            </a>
          </nav>
        </div>
      </div>
    </footer>
  );
}
