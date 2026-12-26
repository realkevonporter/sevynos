//! wgpu backend behind the draw-list (slice 2, 2026-12-25).
//!
//! Renders the same painter-ordered draw-list the RN Views
//! fallback draws, as instanced quads on a real GPU device:
//! Vulkan where an ICD exists, GL (Mesa EGL/GLES — what the
//! SevynOS image stages today) otherwise, and a software adapter
//! (llvmpipe/SwiftShader class) only as the last resort. The
//! adapter actually chosen is reported verbatim (backend, device
//! name, device type, software flag) so the app labels the
//! surface honestly — a CPU adapter is never dressed as GPU.
//!
//! Presentation: the frame renders into an offscreen texture and
//! is read back to RGBA for the surface host (sevyn-gamed), which
//! publishes it into the /sevyn-game-<id> SHM segment the Fabric
//! SevynGameView composites — the MapFrame/WebFrame pattern, not
//! a WebView/canvas disguise. A direct wl_subsurface swapchain
//! is the follow-up once Genesis exposes subsurface placement to
//! app windows; until then this is the smallest real surface.
//!
//! Shader: instanced quad, rounded-corner SDF (coins/player read
//! round, same radius the draw-list carries), top-light vertical
//! gradient as the directional term, fog already applied CPU-side
//! in instance.rs. Depth test off, draw in list order: painter's
//! algorithm identical to the RN Views path.

use crate::instance::{instances_from_draw_list, parse_hex_color, InstanceQuad, SKY_HEX};
use crate::render::Quad;

const SHADER: &str = r#"
struct Viewport { size: vec2<f32>, _pad: vec2<f32> };
@group(0) @binding(0) var<uniform> viewport: Viewport;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) local: vec2<f32>,   // pixels from quad centre
  @location(2) half_size: vec2<f32>,
  @location(3) radius: f32,
  @location(4) shade: f32,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vi: u32,
  @location(0) rect: vec4<f32>,
  @location(1) color: vec4<f32>,
  @location(2) radius_shade: vec2<f32>,
) -> VsOut {
  // Two triangles, corners in order: TL TR BL / TR BR BL.
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
  );
  let c = corners[vi];
  let px = rect.xy + c * rect.zw;
  var out: VsOut;
  out.pos = vec4<f32>(
    px.x / viewport.size.x * 2.0 - 1.0,
    1.0 - px.y / viewport.size.y * 2.0,
    0.0, 1.0,
  );
  out.color = color;
  out.local = (c - vec2<f32>(0.5, 0.5)) * rect.zw;
  out.half_size = rect.zw * 0.5;
  out.radius = radius_shade.x;
  out.shade = radius_shade.y;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  // Rounded-rect SDF coverage (1px AA fringe).
  let r = min(in.radius, min(in.half_size.x, in.half_size.y));
  let q = abs(in.local) - (in.half_size - vec2<f32>(r, r));
  let d = length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - r;
  let coverage = clamp(0.5 - d, 0.0, 1.0);
  if (coverage <= 0.0) { discard; }
  // Directional light: top of the quad catches the light.
  let t = clamp(in.local.y / max(in.half_size.y, 1.0) * 0.5 + 0.5, 0.0, 1.0);
  let light = mix(1.08, 0.88, t) * in.shade;
  return vec4<f32>(in.color.rgb * light, in.color.a * coverage);
}
"#;

/// What adapter the backend actually got — reported to the app
/// so the surface label is honest (software is labeled software).
#[derive(Clone, Debug)]
pub struct AdapterInfo {
    pub backend: String,    // "Vulkan" | "Gl" | ...
    pub name: String,       // device name from the driver
    pub device_type: String, // "DiscreteGpu" | "IntegratedGpu" | "Cpu" | ...
    pub software: bool,     // device_type == Cpu
}

pub struct WgpuRenderer {
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    uniform: wgpu::Buffer,
    bind_group: wgpu::BindGroup,
    pub info: AdapterInfo,
}

fn request_adapter(instance: &wgpu::Instance, fallback: bool) -> Option<wgpu::Adapter> {
    pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        force_fallback_adapter: fallback,
        compatible_surface: None,
    }))
}

impl WgpuRenderer {
    /// Create the renderer on the best adapter available. Err
    /// (with the reason) when no adapter/device exists at all —
    /// the caller falls back to RN Views and labels it.
    pub fn new() -> Result<Self, String> {
        let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
            backends: wgpu::Backends::VULKAN | wgpu::Backends::GL,
            ..Default::default()
        });
        // Real GPU first; software adapter only if nothing else.
        let adapter = request_adapter(&instance, false)
            .or_else(|| request_adapter(&instance, true))
            .ok_or_else(|| "no wgpu adapter (Vulkan/GL unavailable)".to_string())?;
        let ai = adapter.get_info();
        let info = AdapterInfo {
            backend: format!("{:?}", ai.backend),
            name: ai.name.clone(),
            device_type: format!("{:?}", ai.device_type),
            software: ai.device_type == wgpu::DeviceType::Cpu,
        };
        let (device, queue) = pollster::block_on(adapter.request_device(
            &wgpu::DeviceDescriptor {
                label: Some("sevyn-game-engine"),
                required_features: wgpu::Features::empty(),
                required_limits: wgpu::Limits::downlevel_defaults(),
                memory_hints: wgpu::MemoryHints::Performance,
            },
            None,
        ))
        .map_err(|e| format!("wgpu device request failed: {e}"))?;

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("sevyn-game-quads"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let uniform = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("viewport"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: None,
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &bind_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            }],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[&bind_layout],
            push_constant_ranges: &[],
        });
        // Instance layout: rect(4) + color(4) + radius/shade(2).
        let instance_layout = wgpu::VertexBufferLayout {
            array_stride: 40,
            step_mode: wgpu::VertexStepMode::Instance,
            attributes: &[
                wgpu::VertexAttribute {
                    format: wgpu::VertexFormat::Float32x4,
                    offset: 0,
                    shader_location: 0,
                },
                wgpu::VertexAttribute {
                    format: wgpu::VertexFormat::Float32x4,
                    offset: 16,
                    shader_location: 1,
                },
                wgpu::VertexAttribute {
                    format: wgpu::VertexFormat::Float32x2,
                    offset: 32,
                    shader_location: 2,
                },
            ],
        };
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("sevyn-game-quads"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &[instance_layout],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview: None,
            cache: None,
        });
        Ok(Self {
            device,
            queue,
            pipeline,
            uniform,
            bind_group,
            info,
        })
    }

    /// Render one draw-list frame at w x h into RGBA bytes
    /// (row-major, alpha 255). Sky clears the frame.
    pub fn render(&self, quads: &[Quad], width: u32, height: u32) -> Result<Vec<u8>, String> {
        let instances = instances_from_draw_list(quads);
        self.render_instances(&instances, width, height)
    }

    pub fn render_instances(
        &self,
        instances: &[InstanceQuad],
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>, String> {
        if width == 0 || height == 0 || width > 1920 || height > 1080 {
            return Err(format!("bad frame size {width}x{height}"));
        }
        let sky = parse_hex_color(SKY_HEX).unwrap();
        self.queue.write_buffer(
            &self.uniform,
            0,
            &[
                (width as f32).to_le_bytes(),
                (height as f32).to_le_bytes(),
                [0u8; 4],
                [0u8; 4],
            ]
            .concat(),
        );
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("sevyn-game-frame"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&Default::default());

        // Instance buffer (40 bytes per instance).
        let mut bytes = Vec::with_capacity(instances.len() * 40);
        for i in instances {
            for v in i.rect.iter().chain(i.color.iter()) {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
            bytes.extend_from_slice(&i.radius.to_le_bytes());
            bytes.extend_from_slice(&i.shade.to_le_bytes());
        }
        let instance_buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("instances"),
            size: bytes.len().max(40) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        if !bytes.is_empty() {
            self.queue.write_buffer(&instance_buf, 0, &bytes);
        }

        let padded_row = (width * 4).div_ceil(256) * 256;
        let readback = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("readback"),
            size: (padded_row * height) as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("sevyn-game-frame"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: sky[0] as f64,
                            g: sky[1] as f64,
                            b: sky[2] as f64,
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
            });
            if !instances.is_empty() {
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &self.bind_group, &[]);
                pass.set_vertex_buffer(0, instance_buf.slice(..));
                pass.draw(0..6, 0..instances.len() as u32);
            }
        }
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &readback,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit([encoder.finish()]);

        let slice = readback.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        let _ = self.device.poll(wgpu::Maintain::Wait);
        rx.recv()
            .map_err(|_| "wgpu readback channel closed".to_string())?
            .map_err(|e| format!("wgpu readback map failed: {e:?}"))?;
        let data = slice.get_mapped_range();
        let mut out = Vec::with_capacity((width * height * 4) as usize);
        for row in 0..height {
            let start = (row * padded_row) as usize;
            out.extend_from_slice(&data[start..start + (width * 4) as usize]);
        }
        drop(data);
        readback.unmap();
        // Opaque surface: force alpha (SDF fringe blends colour,
        // the segment contract is alpha 255).
        for px in out.chunks_exact_mut(4) {
            px[3] = 255;
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::render::draw_list;
    use crate::runner::{Input, Runner, FIXED_DT};

    /// Real wgpu render when an adapter exists; honest skip (not
    /// a fake pass) when the test box has no Vulkan/GL adapter.
    #[test]
    fn wgpu_renders_draw_list_or_reports_no_adapter() {
        let renderer = match WgpuRenderer::new() {
            Ok(r) => r,
            Err(e) => {
                eprintln!("SKIP wgpu render test: {e}");
                return;
            }
        };
        eprintln!(
            "wgpu adapter: {} {} {} software={}",
            renderer.info.backend, renderer.info.name, renderer.info.device_type,
            renderer.info.software
        );
        let mut r = Runner::new(7, 0);
        r.advance(0.0, Input { start: true, ..Default::default() });
        for _ in 0..60 {
            r.advance(FIXED_DT, Input::default());
        }
        let quads = draw_list(&r, 320.0, 240.0);
        let rgba = renderer.render(&quads, 320, 240).expect("render");
        assert_eq!(rgba.len(), 320 * 240 * 4);
        // Sky at top, track/player below: not a blank frame.
        let sky = parse_hex_color(SKY_HEX).unwrap();
        let top = &rgba[0..4];
        assert!((top[0] as f32 / 255.0 - sky[0]).abs() < 0.05, "sky clear");
        let non_sky = rgba
            .chunks_exact(4)
            .filter(|p| (p[0] as f32 / 255.0 - sky[0]).abs() > 0.05)
            .count();
        assert!(non_sky > 1000, "track/entities painted: {non_sky}");
        assert!(rgba.chunks_exact(4).all(|p| p[3] == 255));
    }
}
