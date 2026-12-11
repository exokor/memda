// Twelve functions in one call chain plus three evaluated statements, planned at --target 40.
const CHAIN_START = 1;
let chainHits = 0;
chainStep1();
function chainStep1() {
  chainHits = chainHits + 1;
  return chainStep2();
}
function chainStep2() {
  return chainStep3();
}
function chainStep3() {
  return chainStep4();
}
function chainStep4() {
  return chainStep5();
}
function chainStep5() {
  return chainStep6();
}
function chainStep6() {
  return chainStep7();
}
function chainStep7() {
  return chainStep8();
}
function chainStep8() {
  return chainStep9();
}
function chainStep9() {
  return chainStep10();
}
function chainStep10() {
  return chainStep11();
}
function chainStep11() {
  return chainStep12();
}
function chainStep12() {
  return CHAIN_START;
}
module.exports = { chainStep1, chainHits };
