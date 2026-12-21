declare module '*.css';
declare module '*.svg?url' {
  const url: string;
  export default url;
}
declare const __SHOAL_VERSION__: string;
