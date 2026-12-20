// Match identical USB cameras by AVFoundation device ID, including after re-enumeration.
// Only external USB video devices are eligible. No audio input is requested.
import AVFoundation
import CoreImage
import Foundation

func devices() -> [AVCaptureDevice] {
    let external: AVCaptureDevice.DeviceType
    if #available(macOS 14, *) {
        external = .external
    } else {
        external = .externalUnknown
    }
    return AVCaptureDevice.DiscoverySession(deviceTypes: [external], mediaType: .video, position: .unspecified)
        .devices.filter { device in
            device.transportType == 0x75736220 && !device.localizedName.lowercased().contains("iphone")
        }
}

final class Frames: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private let context = CIContext()
    private var last = ProcessInfo.processInfo.systemUptime
    let queue = DispatchQueue(label: "station.usb.frames")

    // A quick D405 replug can keep the same USB ID and a silent capture session.
    // Exit this camera helper only. The existing preview service rediscovers it.
    func monitorOverview() {
        queue.asyncAfter(deadline: .now() + 3) { [self] in
            if ProcessInfo.processInfo.systemUptime - last >= 6 {
                FileHandle.standardError.write(Data("D405 color stream stalled. Reopening.\n".utf8))
                exit(6)
            }
            monitorOverview()
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput buffer: CMSampleBuffer,
                       from connection: AVCaptureConnection) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - last >= 0.09, let pixels = buffer.imageBuffer else { return }
        let image = CIImage(cvPixelBuffer: pixels)
        let scale = min(1, 800 / image.extent.width)
        guard let jpeg = context.jpegRepresentation(of: image.transformed(by: CGAffineTransform(scaleX: scale, y: scale)),
            colorSpace: CGColorSpaceCreateDeviceRGB(), options: [:]) else { return }
        do {
            try FileHandle.standardOutput.write(contentsOf: jpeg)
            last = now
        } catch {
            exit(0)
        }
    }
}

let cameras = devices()
if CommandLine.arguments.count == 1 {
    let names = Dictionary(uniqueKeysWithValues: cameras.map { ($0.uniqueID, $0.localizedName) })
    FileHandle.standardOutput.write(try JSONEncoder().encode(names))
    exit(0)
}
guard let camera = cameras.first(where: { $0.uniqueID == CommandLine.arguments[1] }) else { exit(2) }
let session = AVCaptureSession()
let source = try AVCaptureDeviceInput(device: camera)
guard session.canAddInput(source) else { exit(3) }
session.addInput(source)
if session.canSetSessionPreset(.vga640x480) {
    session.sessionPreset = .vga640x480
}
let frames = Frames()
let sink = AVCaptureVideoDataOutput()
sink.alwaysDiscardsLateVideoFrames = true
sink.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
sink.setSampleBufferDelegate(frames, queue: frames.queue)
guard session.canAddOutput(sink) else { exit(4) }
session.addOutput(sink)
if camera.localizedName.lowercased().contains("realsense") && camera.localizedName.contains("405") {
    frames.monitorOverview()
}
session.startRunning()
guard session.isRunning else { exit(5) }
RunLoop.main.run()
