import React from 'react';

export const Footer: React.FC = () => {
  return (
    <footer className="footer-enter border-t border-white/10 bg-[#0f4d3c] px-5 py-3 text-center text-xs text-white/75 sm:py-3.5">
      <div>© {new Date().getFullYear()} Delfin Salonga Health Center — All rights reserved</div>
      <a href="/?offline-scan=1" className="mt-2 inline-flex min-h-11 items-center px-2 font-semibold text-white underline underline-offset-2 hover:text-emerald-100">
        Offline appointment QR scanner
      </a>
    </footer>
  );
};
