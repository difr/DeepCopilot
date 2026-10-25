/* Renders a spread of formulas through the same KaTeX build the webview loads, so a syntax
   that 0.19 dropped shows up here before it shows up in the chat. */
const katex = require('katex');

const items = [
  String.raw`\frac{\partial^2 f}{\partial x^2} = \nabla^2 f`,
  String.raw`\sqrt{a^2 + b^2}`,
  String.raw`\sum_{i=1}^{n} i = \frac{n(n+1)}{2}`,
  String.raw`\int_{0}^{\infty} e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}`,
  String.raw`\begin{pmatrix} a & b \\ c & d \end{pmatrix}`,
  String.raw`\mathbf{A}^{-1} = \frac{1}{\det \mathbf{A}} \operatorname{adj}(\mathbf{A})`,
  String.raw`x_{1,2} = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}`,
  String.raw`\begin{aligned} (a+b)^2 &= a^2 + 2ab + b^2 \\ (a-b)^2 &= a^2 - 2ab + b^2 \end{aligned}`,
  String.raw`\begin{pmatrix} 1 \\ \vdots \\ n \end{pmatrix}`,
  String.raw`\lim_{n \to \infty} \left(1 + \frac{1}{n}\right)^n = e`,
  String.raw`\mathbb{R}^n \to \mathbb{R}^m`,
  String.raw`\hat{y} = \operatorname*{arg\,max}_{c} P(c \mid x)`,
  String.raw`\overset{\text{def}}{=}`,
  String.raw`\underbrace{a + b + \cdots + z}_{26}`,
];

let fail = 0;
for (const tex of items) {
  const html = katex.renderToString(tex, { displayMode: true, throwOnError: false, output: 'html' });
  const bad = html.indexOf('katex-error') >= 0;
  if (bad) fail++;
  console.log((bad ? 'FAIL ' : 'ok   ') + tex);
}
console.log('katex ' + katex.version + ' — ' + (items.length - fail) + '/' + items.length + ' ok');
process.exit(fail ? 1 : 0);
