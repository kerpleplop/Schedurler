// Loaded into the controller before its own code, so tests can set the time it sees.
const RealDate = Date;
let offset = Number(process.env.TEST_NOW) - RealDate.now();

globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length > 0) super(...args);
    else super(RealDate.now() + offset);
  }

  static now() {
    return RealDate.now() + offset;
  }
};

process.on("message", (now) => {
  offset = now - RealDate.now();
  process.send("clock set");
});
