import iconUrl from '../../icon.svg';
import { IVAN_CAPITAL_URL } from '../links';
import { onLinkClick } from '../router';
import { SITE_TITLE } from './NavBar';

/** Site footer, after the Ivan Capital website's: logo, risk notice, copyright. */
export function Footer() {
  return (
    <footer className="footer">
      <div className="footer-inner">
        <a href="/" className="logo" aria-label={`${SITE_TITLE} home`} onClick={(e) => onLinkClick(e, '/')}>
          <img className="logo-mark" src={iconUrl} alt="" aria-hidden="true" />
          {SITE_TITLE}
        </a>
        <p>Trading involves substantial risk of loss. Nothing on this site is financial advice.</p>
        <p className="footer-mono">
          &copy; {new Date().getFullYear()}{' '}
          <a href={IVAN_CAPITAL_URL} target="_blank" rel="noopener noreferrer">
            Ivan Capital
          </a>
        </p>
      </div>
    </footer>
  );
}
