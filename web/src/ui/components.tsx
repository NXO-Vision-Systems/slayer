import type { ButtonHTMLAttributes, ReactNode } from 'react';

/** A drawn plus: the "+" character sits off-centre in every font, so buttons use this. Sized by font-size. */
export function PlusIcon() {
  return (
    <svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" style={{ display: 'block' }}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

type SlashSize = 'xs' | 's' | 'm' | 'l' | 'xl' | 'xxl';
type SlashTone = 'white' | 'gradient' | 'blue' | 'dark';

export function SlashButton({
  size = 'm',
  tone = 'white',
  children,
  className = '',
  ...rest
}: { size?: SlashSize; tone?: SlashTone } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const toneClass = tone === 'white' ? '' : ` slash--${tone}`;
  return (
    <button className={`slash slash--${size}${toneClass} ${className}`} {...rest}>
      <span>{children}</span>
    </button>
  );
}

export function NavLink({ children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button className="nav-link" {...rest}>{children}</button>;
}

export function SearchPill({ placeholder = 'Search (⌘K)', value, onChange }: { placeholder?: string; value?: string; onChange?: (v: string) => void }) {
  return (
    <label className="search-pill">
      <SearchIcon />
      <input placeholder={placeholder} value={value} onChange={onChange && ((e) => onChange(e.target.value))} />
    </label>
  );
}

export function GlassPill({ title, sub, icon }: { title: string; sub: string; icon?: ReactNode }) {
  return (
    <button className="glass-pill">
      {icon}
      <span>
        <b>{title}</b>
        <small>{sub}</small>
      </span>
    </button>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`card ${className}`}>{children}</div>;
}

export function Chip({ children }: { children: ReactNode }) {
  return <span className="chip">{children}</span>;
}

/** Signed number in up/down color, with a real minus sign like TradingView. */
export function Change({ value, suffix = '', digits = 2, className = '' }: { value: number; suffix?: string; digits?: number; className?: string }) {
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return (
    <span className={`${value >= 0 ? 'up' : 'down'} ${className}`}>
      {sign}
      {Math.abs(value).toFixed(digits)}
      {suffix}
    </span>
  );
}

export function PriceBlock({ price, currency, change, changePct }: { price: number; currency: string; change: number; changePct: number }) {
  return (
    <div className="price-block">
      <span className="price-big">{price.toFixed(2)}</span>
      <span className="price-cur">{currency}</span>
      <Change className="price-chg" value={change} />
      <Change className="price-chg" value={changePct} suffix="%" />
    </div>
  );
}

export type WatchItem = { symbol: string; last: number; chg: number; chgPct: number };

export function Watchlist({ groups, selected, onSelect }: { groups: { name: string; items: WatchItem[] }[]; selected?: string; onSelect?: (symbol: string) => void }) {
  return (
    <div>
      <div className="wl-head">Watchlist</div>
      <div className="wl-cols">
        <span>Symbol</span>
        <span>Last</span>
        <span>Chg</span>
        <span>Chg%</span>
      </div>
      {groups.map((g) => (
        <div key={g.name}>
          <div className="wl-group t-group">{g.name}</div>
          {g.items.map((it) => (
            <div key={it.symbol} className="wl-row" aria-selected={it.symbol === selected} onClick={() => onSelect?.(it.symbol)}>
              <span className="wl-sym">
                <span className="sym-dot">{it.symbol[0]}</span>
                {it.symbol}
              </span>
              <span>{it.last.toLocaleString('en-US', { minimumFractionDigits: 2 })}</span>
              <Change value={it.chg} />
              <Change value={it.chgPct} suffix="%" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function TradeBoxes({ bid, ask }: { bid: number; ask: number }) {
  return (
    <div className="trade">
      <button className="trade-box trade-box--sell">
        {bid.toFixed(2)}
        <small>SELL</small>
      </button>
      <span className="trade-spread">{(ask - bid).toFixed(2)}</span>
      <button className="trade-box trade-box--buy">
        {ask.toFixed(2)}
        <small>BUY</small>
      </button>
    </div>
  );
}

export function SearchIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M12 12l4 4" />
    </svg>
  );
}
