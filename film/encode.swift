// Makes an H.264 film from the frames record.ts wrote.
//
//   swiftc -O film/encode.swift -o out/encode && out/encode <framesdir> <out.mp4> [fps] [megabits]

import AVFoundation
import CoreGraphics
import Foundation
import ImageIO

struct Frame: Decodable {
  let file: String
  let at: Double
}

let args = CommandLine.arguments
let dir = URL(fileURLWithPath: args[1])
let out = URL(fileURLWithPath: args[2])
let fps = args.count > 3 ? Int32(args[3])! : 30
let megabits = args.count > 4 ? Double(args[4])! : 9

let frames = try JSONDecoder().decode(
  [Frame].self, from: Data(contentsOf: dir.appendingPathComponent("frames.json")))

func image(_ name: String) -> CGImage {
  let source = CGImageSourceCreateWithURL(dir.appendingPathComponent(name) as CFURL, nil)!
  return CGImageSourceCreateImageAtIndex(source, 0, nil)!
}

let first = image(frames[0].file)
let width = first.width - first.width % 2
let height = first.height - first.height % 2

try? FileManager.default.removeItem(at: out)
let writer = try AVAssetWriter(outputURL: out, fileType: .mp4)
let input = AVAssetWriterInput(
  mediaType: .video,
  outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: width,
    AVVideoHeightKey: height,
    AVVideoCompressionPropertiesKey: [
      AVVideoAverageBitRateKey: Int(megabits * 1_000_000),
      AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      AVVideoMaxKeyFrameIntervalKey: Int(fps) * 2,
    ],
  ])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(
  assetWriterInput: input,
  sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
  ])
writer.add(input)
writer.startWriting()
writer.startSession(atSourceTime: .zero)

func buffer(_ picture: CGImage) -> CVPixelBuffer {
  var made: CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &made)
  let pixels = made!
  CVPixelBufferLockBaseAddress(pixels, [])
  let context = CGContext(
    data: CVPixelBufferGetBaseAddress(pixels),
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: CVPixelBufferGetBytesPerRow(pixels),
    space: CGColorSpace(name: CGColorSpace.sRGB)!,
    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  )!
  // The picture keeps its size; an odd last row or column falls outside.
  context.draw(
    picture, in: CGRect(x: 0, y: height - picture.height, width: picture.width, height: picture.height))
  CVPixelBufferUnlockBaseAddress(pixels, [])
  return pixels
}

// The film holds one more second on its last frame.
let total = Int((frames.last!.at + 1.0) * Double(fps))
var next = 0
var shown = -1
var current: CVPixelBuffer?
for index in 0..<total {
  let t = Double(index) / Double(fps)
  while next < frames.count && frames[next].at <= t { next += 1 }
  let want = max(0, next - 1)
  if want != shown {
    current = buffer(image(frames[want].file))
    shown = want
  }
  while !input.isReadyForMoreMediaData { usleep(2000) }
  adaptor.append(current!, withPresentationTime: CMTime(value: CMTimeValue(index), timescale: fps))
}

input.markAsFinished()
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
if writer.status != .completed {
  print("failed:", writer.error?.localizedDescription ?? "unknown")
  exit(1)
}
print("\(out.lastPathComponent): \(width)x\(height), \(total) frames at \(fps) fps, \(String(format: "%.1f", Double(total) / Double(fps)))s")
