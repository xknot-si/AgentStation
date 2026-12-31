import { h } from "vue";

const STROKE = 1.75;
const HEADER_STROKE = 2.35;

function iconAttrs(props, attrs) {
  const filled = props.filled === true || props.filled === "";
  const rest = { ...attrs };
  delete rest.filled;
  delete rest.weight;
  return {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: "0 0 24 24",
    width: "1em",
    height: "1em",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": rest["aria-hidden"] !== false,
    ...rest,
    class: rest.class,
    fill: filled ? "currentColor" : "none",
    stroke: filled ? "none" : "currentColor",
    "stroke-width": props.weight === "header" ? HEADER_STROKE : STROKE,
  };
}

function knotIcon(children) {
  return (props, { attrs }) => h("svg", iconAttrs(props, attrs), children);
}

export const LanguageIcon = knotIcon([
  h("circle", { cx: 12, cy: 12, r: 8 }),
  h("path", { d: "M4 12h16" }),
  h("path", { d: "M12 4c2.2 2.4 3.3 5.1 3.3 8s-1.1 5.6-3.3 8c-2.2-2.4-3.3-5.1-3.3-8s1.1-5.6 3.3-8Z" }),
]);
export const UserIcon = knotIcon([
  h("circle", { cx: 12, cy: 8, r: 3.5 }),
  h("path", { d: "M5 19c0-3.5 3-6 7-6s7 2.5 7 6" }),
]);
export const MailIcon = knotIcon([
  h("rect", { x: 3.5, y: 5.5, width: 17, height: 13, rx: 2.4 }),
  h("path", { d: "m4.8 7.6 7.2 5.3 7.2-5.3" }),
]);
export const BackIcon = knotIcon([h("path", { d: "M15 5 8 12l7 7" })]);
export const ChevronDownIcon = knotIcon([h("path", { d: "m6 9 6 6 6-6" })]);
export const CheckIcon = knotIcon([h("path", { d: "M5 12.5 10 17.5 19 7" })]);
export const PaperclipIcon = knotIcon([
  h("path", { d: "m8.5 12.5 6.2-6.2a2.6 2.6 0 0 1 3.7 3.7l-7.6 7.6a3.6 3.6 0 0 1-5.1-5.1l7-7" }),
]);
export const ImageIcon = knotIcon([
  h("rect", { x: 4, y: 5, width: 16, height: 14, rx: 2 }),
  h("circle", { cx: 9, cy: 10, r: 1.5 }),
  h("path", { d: "m4.5 15.5 4.2-3.4 3.6 3 2.2-1.8 5 3.7" }),
]);
export const LongImageIcon = knotIcon([
  h("rect", { x: 7, y: 3.5, width: 10, height: 17, rx: 2 }),
  h("path", { d: "M9.6 7.4h4.8M9.6 10.4h4.8M9.4 13.4h3.2" }),
]);
export const VideoIcon = knotIcon([
  h("rect", { x: 3.5, y: 6, width: 17, height: 12, rx: 2 }),
  h("path", { d: "m10 9.5 5 2.5-5 2.5V9.5Z" }),
]);
export const AudioIcon = knotIcon([
  h("path", { d: "M4 10v4h3l4 3V7L7 10H4Z" }),
  h("path", { d: "M16 9.5a3.5 3.5 0 0 1 0 5" }),
  h("path", { d: "M18.5 7a7 7 0 0 1 0 10" }),
]);
export const CloseIcon = knotIcon([h("path", { d: "M7 7 17 17M17 7 7 17" })]);
export const ShareIcon = knotIcon([
  h("circle", { cx: 18, cy: 5.5, r: 2.6 }),
  h("circle", { cx: 6, cy: 12, r: 2.6 }),
  h("circle", { cx: 18, cy: 18.5, r: 2.6 }),
  h("path", { d: "m8.4 10.8 7.2-4" }),
  h("path", { d: "m8.4 13.2 7.2 4" }),
]);
export const CopyIcon = knotIcon([
  h("rect", { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
  h("path", { d: "M7 15H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v1" }),
]);
