declare module "bash-parser" {
  type BashParser = (source: string) => unknown;

  const parse: BashParser;
  export default parse;
}
