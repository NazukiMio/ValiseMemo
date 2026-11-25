// Test stand-in for @earendil-works/pi-tui, which Pi supplies at run time.
export class Text {
  constructor(text) { this.text = text; }
}
export class Box {
  constructor() { this.children = []; }
  addChild(c) { this.children.push(c); }
}
