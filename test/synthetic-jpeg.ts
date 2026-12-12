/** Solid grey baseline JPEG. Each 8×8 block has just two zero bits
 * (zero DC difference and end of AC), with one code per Huffman table. */
export function greyJpeg(width: number, height: number) {
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const scan = Buffer.alloc(Math.ceil(blocks / 4));
  if (blocks % 4) scan[scan.length - 1] = 255 >>> (2 * (blocks % 4));
  const code = [1, ...Array(15).fill(0), 0];
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xdb, 0, 67, 0, ...Array(64).fill(1)]),
    Buffer.from([
      0xff,
      0xc0,
      0,
      11,
      8,
      height >> 8,
      height & 255,
      width >> 8,
      width & 255,
      1,
      1,
      0x11,
      0,
    ]),
    Buffer.from([0xff, 0xc4, 0, 38, 0, ...code, 0x10, ...code]),
    Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]),
    scan,
    Buffer.from([0xff, 0xd9]),
  ]);
}
