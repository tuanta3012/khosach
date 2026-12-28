import React, { useState, useRef, useEffect } from 'react';
import {
  Clock,
  History,
  ArrowDownAZ,
  ArrowUpZA,
  Check,
  Shuffle,
} from 'lucide-react';

export type BookSortOption = 'recent' | 'random' | 'newest' | 'oldest' | 'title_asc' | 'title_desc';

export const BOOK_SORT_STORAGE_KEY = 'book_library_sort_by';

interface SortSelectDropdownProps {
  value: BookSortOption;
  onChange: (sort: BookSortOption) => void;
  className?: string;
}

export const SORT_OPTIONS: {
  id: BookSortOption;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'recent', label: 'Recent', icon: History },
  { id: 'random', label: 'Ngẫu nhiên', icon: Shuffle },
  { id: 'newest', label: 'Mới nhất', icon: Clock },
  { id: 'oldest', label: 'Cũ nhất', icon: History },
  { id: 'title_asc', label: 'A → Z', icon: ArrowDownAZ },
  { id: 'title_desc', label: 'Z → A', icon: ArrowUpZA },
];

export function normalizeBookSortOption(raw: string | null | undefined): BookSortOption {
  if (raw && SORT_OPTIONS.some((opt) => opt.id === raw)) {
    return raw as BookSortOption;
  }
  return 'recent';
}

export const SortSelectDropdown: React.FC<SortSelectDropdownProps> = ({
  value,
  onChange,
  className = '',
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('touchstart', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [isOpen]);

  const selectedItem = SORT_OPTIONS.find((s) => s.id === value) || SORT_OPTIONS[0];
  const CurrentIcon = selectedItem.icon;

  const handleSelect = (sortId: BookSortOption) => {
    onChange(sortId);
    setIsOpen(false);
  };

  return (
    <div ref={containerRef} className={`relative inline-block ${className}`}>
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        className="h-9.5 w-9.5 bg-surface hover:bg-surface-muted border border-line hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/20 rounded-xl text-ink transition-all flex items-center justify-center shadow-2xs cursor-pointer select-none active:scale-95 shrink-0"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        title={`Sắp xếp: ${selectedItem.label}`}
        aria-label={`Sắp xếp: ${selectedItem.label}`}
      >
        <CurrentIcon className="w-4 h-4 text-accent shrink-0" />
      </button>

      {isOpen && (
        <div className="absolute left-0 top-full mt-1.5 w-40 bg-surface border border-line rounded-xl shadow-xl z-50 p-1 space-y-0.5 animate-in fade-in zoom-in-95 duration-100">
          {SORT_OPTIONS.map((opt) => {
            const isSelected = opt.id === value;
            const IconComponent = opt.icon;

            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => handleSelect(opt.id)}
                className={`w-full min-h-[40px] px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all text-left flex items-center justify-between cursor-pointer active:scale-95 ${
                  isSelected
                    ? 'bg-accent-soft text-accent font-bold'
                    : 'text-ink hover:bg-surface-muted'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <IconComponent
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isSelected ? 'text-accent' : 'text-ink-subtle'
                    }`}
                  />
                  <span className="truncate">{opt.label}</span>
                </div>
                {isSelected && (
                  <Check className="w-3.5 h-3.5 text-accent stroke-[3] shrink-0 ml-1.5" />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
