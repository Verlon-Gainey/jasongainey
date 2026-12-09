import { createContext } from 'react';

// Inside a framed page (pages.framed) the page's card gives the width and
// padding, so sections don't add their own (Section's Box).
export const FramedContext = createContext(false);
