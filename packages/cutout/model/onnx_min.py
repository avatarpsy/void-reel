# the few ONNX fields needed to rewire a graph; everything else is carried through untouched
from google.protobuf import descriptor_pb2 as d, descriptor_pool, message_factory
f=d.FileDescriptorProto(name='o.proto',package='o',syntax='proto2'); T=d.FieldDescriptorProto
def msg(n,*fs):
    m=f.message_type.add(name=n)
    for nm,no,ty,rep in fs:
        x=m.field.add(name=nm,number=no,label=3 if rep else 1)
        if isinstance(ty,str): x.type=11; x.type_name='.o.'+ty
        else: x.type=ty
        if rep and ty in(3,5): x.options.packed=(nm!='ints')
S,I,B,F32,I32=T.TYPE_STRING,T.TYPE_INT64,T.TYPE_BYTES,T.TYPE_FLOAT,T.TYPE_INT32
msg('Tensor',('dims',1,I,1),('data_type',2,I32,0),('int64_data',7,I,1),('name',8,S,0),('raw_data',9,B,0))
msg('Attr',('name',1,S,0),('f',2,F32,0),('i',3,I,0),('s',4,B,0),('t',5,'Tensor',0),('ints',8,I,1),('type',20,I32,0))
msg('Node',('input',1,S,1),('output',2,S,1),('name',3,S,0),('op_type',4,S,0),('attribute',5,'Attr',1),('domain',7,S,0))
msg('Dim',('dim_value',1,I,0))
msg('Shape',('dim',1,'Dim',1))
msg('TT',('elem_type',1,I32,0),('shape',2,'Shape',0))
msg('Type',('tensor_type',1,'TT',0))
msg('VI',('name',1,S,0),('type',2,'Type',0))
msg('Graph',('node',1,'Node',1),('name',2,S,0),('initializer',5,'Tensor',1),('input',11,'VI',1),('output',12,'VI',1),('value_info',13,'VI',1))
msg('Opset',('domain',1,S,0),('version',2,I,0))
msg('Model',('graph',7,'Graph',0),('opset_import',8,'Opset',1))
p=descriptor_pool.DescriptorPool(); p.Add(f); C={n:message_factory.GetMessageClass(p.FindMessageTypeByName('o.'+n)) for n in('Tensor','Attr','Node','VI','Graph','Model')}
def load(x): m=C['Model'](); m.ParseFromString(open(x,'rb').read()); return m
