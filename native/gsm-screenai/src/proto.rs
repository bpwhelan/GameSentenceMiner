/// Minimal protobuf wire format, for the models' config files and the VisualAnnotation response.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u64)]
pub enum WireType {
    Varint = 0,
    Fixed64 = 1,
    Len = 2,
    Fixed32 = 5,
}

impl WireType {
    fn from_u64(v: u64) -> Option<Self> {
        match v {
            0 => Some(Self::Varint),
            1 => Some(Self::Fixed64),
            2 => Some(Self::Len),
            5 => Some(Self::Fixed32),
            _ => None,
        }
    }
}

#[derive(Default)]
pub struct ProtoWriter {
    pub bytes: Vec<u8>,
}

impl ProtoWriter {
    pub fn new() -> Self {
        Self { bytes: Vec::new() }
    }

    #[inline]
    pub fn varint(&mut self, mut v: u64) {
        while v >= 0x80 {
            self.bytes.push((v as u8) | 0x80);
            v >>= 7;
        }
        self.bytes.push(v as u8);
    }

    #[inline]
    pub fn tag(&mut self, field: u32, wire_type: WireType) {
        self.varint(((field as u64) << 3) | (wire_type as u64));
    }

    #[inline]
    pub fn int(&mut self, field: u32, v: i64) {
        self.tag(field, WireType::Varint);
        self.varint(v as u64);
    }

    #[inline]
    #[allow(dead_code)]
    pub fn bool(&mut self, field: u32, v: bool) {
        self.int(field, if v { 1 } else { 0 });
    }

    #[inline]
    #[allow(dead_code)]
    pub fn float(&mut self, field: u32, v: f32) {
        self.tag(field, WireType::Fixed32);
        self.bytes.extend_from_slice(&v.to_bits().to_le_bytes());
    }

    #[inline]
    #[allow(dead_code)]
    pub fn double(&mut self, field: u32, v: f64) {
        self.tag(field, WireType::Fixed64);
        self.bytes.extend_from_slice(&v.to_bits().to_le_bytes());
    }

    #[inline]
    pub fn bytes(&mut self, field: u32, s: &[u8]) {
        self.tag(field, WireType::Len);
        self.varint(s.len() as u64);
        self.bytes.extend_from_slice(s);
    }

    #[inline]
    pub fn string(&mut self, field: u32, s: &str) {
        self.bytes(field, s.as_bytes());
    }

    #[inline]
    pub fn message(&mut self, field: u32, w: &ProtoWriter) {
        self.bytes(field, &w.bytes);
    }
}

/// Iterates the fields of one serialized message: `while r.next() { match r.field { ... } }`.
pub struct ProtoReader<'a> {
    buf: &'a [u8],
    p: usize,
    pub ok: bool,
    pub field: u32,
    pub wire_type: WireType,
    pub varint: u64,
    fixed32: u32,
    fixed64: u64,
    pub bytes: &'a [u8],
}

impl<'a> ProtoReader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self {
            buf: data,
            p: 0,
            ok: true,
            field: 0,
            wire_type: WireType::Varint,
            varint: 0,
            fixed32: 0,
            fixed64: 0,
            bytes: &[],
        }
    }

    #[inline]
    pub fn int64(&self) -> i64 {
        self.varint as i64
    }

    #[inline]
    pub fn int(&self) -> i32 {
        self.int64() as i32
    }

    #[inline]
    pub fn float32(&self) -> f32 {
        f32::from_bits(self.fixed32)
    }

    #[inline]
    pub fn float64(&self) -> f64 {
        f64::from_bits(self.fixed64)
    }

    #[inline]
    pub fn string(&self) -> String {
        String::from_utf8_lossy(self.bytes).into_owned()
    }

    pub fn next(&mut self) -> bool {
        if self.p >= self.buf.len() || !self.ok {
            return false;
        }
        let Some(key) = self.read_varint() else {
            return false;
        };
        self.field = (key >> 3) as u32;
        let Some(wt) = WireType::from_u64(key & 7) else {
            return self.fail();
        };
        self.wire_type = wt;
        match wt {
            WireType::Varint => {
                let Some(v) = self.read_varint() else {
                    return false;
                };
                self.varint = v;
            }
            WireType::Fixed64 => {
                if self.buf.len() - self.p < 8 {
                    return self.fail();
                }
                self.fixed64 = u64::from_le_bytes(self.buf[self.p..self.p + 8].try_into().unwrap());
                self.p += 8;
            }
            WireType::Fixed32 => {
                if self.buf.len() - self.p < 4 {
                    return self.fail();
                }
                self.fixed32 = u32::from_le_bytes(self.buf[self.p..self.p + 4].try_into().unwrap());
                self.p += 4;
            }
            WireType::Len => {
                let Some(n) = self.read_varint() else {
                    return false;
                };
                if ((self.buf.len() - self.p) as u64) < n {
                    return self.fail();
                }
                let n = n as usize;
                self.bytes = &self.buf[self.p..self.p + n];
                self.p += n;
            }
        }
        true
    }

    fn fail(&mut self) -> bool {
        self.ok = false;
        false
    }

    fn read_varint(&mut self) -> Option<u64> {
        let mut v: u64 = 0;
        let mut shift: u32 = 0;
        while shift < 64 && self.p < self.buf.len() {
            let b = self.buf[self.p];
            self.p += 1;
            v |= ((b & 0x7F) as u64) << shift;
            if b & 0x80 == 0 {
                return Some(v);
            }
            shift += 7;
        }
        self.ok = false;
        None
    }
}
