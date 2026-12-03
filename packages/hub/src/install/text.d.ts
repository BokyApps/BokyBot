// Files Bun imports as text (`with { type: "text" }`): the installer scripts (D-11).
declare module "*.sh" {
  const text: string;
  export default text;
}

declare module "*.ps1" {
  const text: string;
  export default text;
}
