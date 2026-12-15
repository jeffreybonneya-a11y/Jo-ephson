import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { useViewportScrollLock } from '@/src/lib/modalLock';

export interface ViewportModalProps {
  isOpen: boolean;
  onClose?: () => void;
  id?: string;
  zIndexClass?: string;
  overlayClassName?: string;
  cardClassName?: string;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  dataAttributes?: Record<string, string | undefined>;
  children: React.ReactNode;
}

export default function ViewportModal({
  isOpen,
  onClose,
  id,
  zIndexClass = 'z-[120]',
  overlayClassName = 'bg-slate-950/85 backdrop-blur-md',
  cardClassName = '',
  closeOnBackdrop = true,
  closeOnEscape = true,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  dataAttributes,
  children,
}: ViewportModalProps) {
  useViewportScrollLock(isOpen);

  useEffect(() => {
    if (!isOpen || !closeOnEscape || !onClose || typeof window === 'undefined') {
      return;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, closeOnEscape, onClose]);

  if (!isOpen || typeof document === 'undefined') {
    return null;
  }

  const modalNode = (
    <AnimatePresence>
      <div
        id={id}
        {...dataAttributes}
        className={`fixed inset-0 ${zIndexClass} box-border flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-hidden`}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
      >
        {/* Viewport-locked backdrop */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={() => {
            if (closeOnBackdrop && onClose) {
              onClose();
            }
          }}
          className={`fixed inset-0 ${overlayClassName} ${
            closeOnBackdrop && onClose ? 'cursor-pointer' : ''
          }`}
        />

        {/* Viewport-centered dialog card with internal-only scroll fallback */}
        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: 12 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95, y: 12 }}
          transition={{ duration: 0.2, ease: 'easeOut' }}
          onClick={(e) => e.stopPropagation()}
          className={`relative z-10 box-border w-full max-w-[calc(100vw-1.5rem)] max-h-[calc(100dvh-1.5rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] overflow-y-auto overflow-x-hidden overscroll-contain ${cardClassName}`}
        >
          {children}
        </motion.div>
      </div>
    </AnimatePresence>
  );

  return createPortal(modalNode, document.body);
}
